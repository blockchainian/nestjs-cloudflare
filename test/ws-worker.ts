import 'reflect-metadata';

import { AsyncLocalStorage } from 'node:async_hooks';

import {
  type CanActivate,
  type ExecutionContext as NestExecutionContext,
  type INestApplication,
  Injectable,
  UseGuards,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import {
  ConnectedSocket,
  MessageBody,
  SubscribeMessage,
  WebSocketGateway,
  WsException,
} from '@nestjs/websockets';
import { of } from 'rxjs';

import {
  CLOUDFLARE_EVENT_SCOPES,
  type CloudflareEventScope,
} from '../src/index.js';
import {
  CloudflareWebSocketAdapter,
  CloudflareWebSocketDurableObject,
  CloudflareWebSocketGatewayDurableObject,
  getCloudflareWebSocketContext,
  InvalidWebSocketMessageException,
} from '../src/websockets/index.js';

@Injectable()
class MessageScopeTracker implements CloudflareEventScope {
  private readonly storage = new AsyncLocalStorage<{
    id: number;
    closed: boolean;
  }>();

  private nextId = 0;

  public async run<T>(
    _context: unknown,
    callback: () => Promise<T> | T,
  ): Promise<T> {
    const scope = { id: ++this.nextId, closed: false };

    try {
      return await this.storage.run(scope, callback);
    } finally {
      scope.closed = true;
    }
  }

  public current() {
    return this.storage.getStore();
  }
}

@Injectable()
class AuthenticationState {
  private readonly authenticated = new WeakSet<WebSocket>();
  private releaseAuthentication?: () => void;

  public async authenticate(socket: WebSocket): Promise<void> {
    const completion = new Promise<void>(resolve => {
      this.releaseAuthentication = resolve;
    });

    socket.send(JSON.stringify({ event: 'authentication-started' }));
    await completion;
    this.authenticated.add(socket);
  }

  public isAuthenticated(socket: WebSocket): boolean {
    return this.authenticated.has(socket);
  }

  public release(): void {
    this.releaseAuthentication?.();
  }
}

export { TransportRoom } from './durable-objects/transport-worker.js';
export { ActiveErrorRoom } from './websockets/error-worker.js';
export { HibernatingErrorRoom } from './websockets/error-worker.js';
export { MultiGatewayRoom } from './websockets/multi-path-worker.js';
export { ActiveTransportRoom } from './websockets/transport-worker.js';
export { HibernatingTransportRoom } from './websockets/transport-worker.js';

@Injectable()
class EchoService extends AuthenticationState {
  public disconnects = 0;

  public reply(value: string): string {
    return `Nest:${value}`;
  }
}

@Injectable()
class MessageGuard implements CanActivate {
  public canActivate(context: NestExecutionContext): boolean {
    return context.switchToWs().getData() !== 'denied';
  }
}

@WebSocketGateway({ path: '/chat' })
class EchoGateway {
  constructor(
    private readonly echo: EchoService,
    private readonly scopeTracker: MessageScopeTracker,
  ) {}

  @SubscribeMessage('authenticate')
  public async authenticate(@ConnectedSocket() socket: WebSocket) {
    await this.echo.authenticate(socket);

    return { event: 'authenticated' };
  }

  @SubscribeMessage('subscribe')
  public subscribe(@ConnectedSocket() socket: WebSocket) {
    return {
      event: 'subscribed',
      authenticated: this.echo.isAuthenticated(socket),
    };
  }

  @UseGuards(MessageGuard)
  @SubscribeMessage('echo')
  public echoMessage(@MessageBody() value: string) {
    return { event: 'reply', data: this.echo.reply(value) };
  }

  @SubscribeMessage('stream')
  public stream() {
    return of({ event: 'item', data: 1 }, { event: 'item', data: 2 });
  }

  @SubscribeMessage('state')
  public state(@ConnectedSocket() socket: WebSocket) {
    return { event: 'state', data: socket.deserializeAttachment() as unknown };
  }

  @SubscribeMessage('failure')
  public failure() {
    throw new WsException('Rejected by Nest');
  }

  @SubscribeMessage('scope')
  public async scope(@MessageBody() label: string) {
    const before = this.scopeTracker.current();

    await Promise.resolve();

    const after = this.scopeTracker.current();

    return {
      event: 'scope',
      data: {
        label,
        beforeId: before?.id ?? null,
        beforeClosed: before?.closed ?? null,
        afterId: after?.id ?? null,
        afterClosed: after?.closed ?? null,
      },
    };
  }

  public handleDisconnect() {
    this.echo.disconnects++;
  }
}

async function bootstrap(adapter: CloudflareWebSocketAdapter) {
  const module = await Test.createTestingModule({
    providers: [
      EchoGateway,
      EchoService,
      MessageGuard,
      MessageScopeTracker,
      { provide: CLOUDFLARE_EVENT_SCOPES, useExisting: MessageScopeTracker },
    ],
  }).compile();

  const app = module.createNestApplication();

  app.useLogger(false);
  app.useWebSocketAdapter(adapter);
  await app.init();

  return app;
}

export class SocketRoom extends CloudflareWebSocketDurableObject {
  private readonly application: Promise<INestApplication>;

  constructor(ctx: DurableObjectState, bindings: Cloudflare.Env) {
    const adapter = new CloudflareWebSocketAdapter({
      maxConcurrentMessages: ctx.id.name?.startsWith('serial-') ? 1 : undefined,
    });

    let application: Promise<INestApplication> | undefined;

    const getApplication = () =>
      (application ??= (async () => {
        const activation =
          ((await ctx.storage.get<number>('activations')) ?? 0) + 1;

        await ctx.storage.put('activations', activation);

        for (const socket of ctx.getWebSockets()) {
          socket.serializeAttachment({ activation });
        }

        return bootstrap(adapter);
      })());

    super(ctx, bindings, { adapter, path: '/chat', getApplication });
    this.application = getApplication();
  }

  public async fetch(request: Request): Promise<Response> {
    const response = await super.fetch(request);
    const activation = await this.ctx.storage.get<number>('activations');

    for (const socket of this.ctx.getWebSockets()) {
      socket.serializeAttachment({ activation });
    }

    return response;
  }

  public async release(): Promise<void> {
    (await this.application).get(EchoService).release();
  }

  public async disconnections(): Promise<number> {
    return (await this.application).get(EchoService).disconnects;
  }
}

export class ParserRoom extends CloudflareWebSocketDurableObject {
  constructor(ctx: DurableObjectState, bindings: Cloudflare.Env) {
    const adapter = new CloudflareWebSocketAdapter({
      messageParser(frame) {
        const text =
          typeof frame === 'string' ? frame : new TextDecoder().decode(frame);

        if (text === 'skip') {
          return;
        }

        if (text === 'explode') {
          throw new Error('Application parser failed');
        }

        const separator = text.indexOf(':');

        if (separator < 0) {
          throw new InvalidWebSocketMessageException('Expected event:payload');
        }

        return {
          event: text.slice(0, separator),
          data: text.slice(separator + 1),
        };
      },
    });

    super(ctx, bindings, {
      adapter,
      path: '/chat',
      getApplication: () => bootstrap(adapter),
    });
  }
}

@WebSocketGateway({ path: '/ws' })
class MultiPathGateway {
  constructor(
    private readonly authentication: AuthenticationState,
    private readonly scopeTracker: MessageScopeTracker,
  ) {}

  @SubscribeMessage('authenticate')
  public async authenticate(@ConnectedSocket() socket: WebSocket) {
    await this.authentication.authenticate(socket);

    return { event: 'authenticated' };
  }

  @SubscribeMessage('subscribe')
  public subscribe(@ConnectedSocket() socket: WebSocket) {
    return {
      event: 'subscribed',
      authenticated: this.authentication.isAuthenticated(socket),
    };
  }

  @SubscribeMessage('broadcast')
  public broadcast(
    @ConnectedSocket() socket: WebSocket,
    @MessageBody() value: string,
  ) {
    const context = getCloudflareWebSocketContext(socket);

    for (const peer of context.sockets) {
      peer.send(`frame:${value}:${context.ctx.id.toString()}`);
    }

    return null;
  }

  @SubscribeMessage('state')
  public state(@ConnectedSocket() socket: WebSocket) {
    const context = getCloudflareWebSocketContext(socket);

    return { event: 'state', data: context.storage === context.ctx.storage };
  }

  @SubscribeMessage('scope')
  public async scope(@MessageBody() label: string) {
    const before = this.scopeTracker.current();

    await Promise.resolve();

    const after = this.scopeTracker.current();

    return {
      event: 'scope',
      data: {
        label,
        beforeId: before?.id ?? null,
        beforeClosed: before?.closed ?? null,
        afterId: after?.id ?? null,
        afterClosed: after?.closed ?? null,
      },
    };
  }
}

async function bootstrapMultiPath(adapter: CloudflareWebSocketAdapter) {
  const module = await Test.createTestingModule({
    providers: [
      MultiPathGateway,
      AuthenticationState,
      MessageScopeTracker,
      { provide: CLOUDFLARE_EVENT_SCOPES, useExisting: MessageScopeTracker },
    ],
  }).compile();

  const app = module.createNestApplication();

  app.useLogger(false);
  app.useWebSocketAdapter(adapter);
  await app.init();

  return app;
}

export class GatewayRoom extends CloudflareWebSocketGatewayDurableObject {
  private readonly application: Promise<INestApplication>;

  public async release(): Promise<void> {
    (await this.application).get(AuthenticationState).release();
  }

  constructor(ctx: DurableObjectState, bindings: Cloudflare.Env) {
    const adapter = new CloudflareWebSocketAdapter({
      maxConcurrentMessages: ctx.id.name?.startsWith('serial-') ? 1 : undefined,
      messageSerializer: value =>
        new TextEncoder().encode(JSON.stringify(value)).buffer,
    });

    const application = bootstrapMultiPath(adapter);

    super(ctx, bindings, {
      adapter,
      paths: ['/ws', '/mobula'],
      getApplication: () => application,
    });

    this.application = application;
  }

  protected nonWebSocketFetch(request: Request): Response {
    return new Response(`custom:${new URL(request.url).pathname}`);
  }
}

export {
  FragileActiveRoom,
  FragileHibernatingRoom,
  FragileNativeRoom,
  HealthyActiveRoom,
  HealthyHibernatingRoom,
  HealthyNativeRoom,
} from './durable-objects/controller-initialization-worker.js';

export default {
  fetch(request: Request, bindings: Cloudflare.Env) {
    const path = new URL(request.url).pathname;

    if (path.startsWith('/socket-error/')) {
      const [, , host, name] = path.split('/');

      const namespace = (
        bindings as unknown as Record<string, DurableObjectNamespace>
      )[host];

      return namespace
        .getByName(name)
        .fetch(new Request('https://worker.test/errors', request));
    }

    return new Response('WebSocket test worker');
  },
};

export { ActiveScopeRoom } from './durable-scope-worker.js';
export { HibernatingScopeRoom } from './durable-scope-worker.js';
export { NativeScopeRoom } from './durable-scope-worker.js';
export { UpstreamRoom } from './durable-scope-worker.js';
export { TypeOrmActiveRoom } from './typeorm/durable-scope-rooms.js';
export { TypeOrmHibernatingRoom } from './typeorm/durable-scope-rooms.js';
