import type { INestApplication, InjectionToken } from '@nestjs/common';

import {
  attachDurableObjectContext,
  resolveForDurableObject,
} from '../durable-objects/context.js';
import { CloudflareDurableObjectHost } from '../durable-objects/host.js';
import { runWithEventScopes } from '../worker/event-scope.js';
import { completeWebSocketClose } from './close-handshake.js';
import type { CloudflareWebSocketDurableObjectOptions } from './interfaces/durable-object-options.interface.js';
import { InvalidWebSocketMessageException } from './invalid-message.exception.js';

type IncomingRequest = Request<unknown, IncomingRequestCfProperties>;

/**
 * Hosts a Nest gateway using the Durable Object WebSocket Hibernation API.
 *
 * @publicApi
 */
export abstract class CloudflareWebSocketDurableObject<
  Env = Cloudflare.Env,
> extends CloudflareDurableObjectHost<Env> {
  private readonly ready: Promise<INestApplication>;
  private readonly tag: string;

  constructor(
    ctx: DurableObjectState,
    env: Env,
    private readonly options: CloudflareWebSocketDurableObjectOptions,
  ) {
    super(ctx, env, options);
    const tag = `nestjs:${options.path}`;

    this.tag = tag;

    this.ready = (async () => {
      const app = await options.getApplication();

      for (const socket of ctx.getWebSockets(tag)) {
        attachDurableObjectContext(socket, ctx);
        options.adapter.connect(options.path, socket);
      }

      return app;
    })();
  }

  /** Resolves object-owned providers from fetch, alarm, and RPC handlers. */
  protected async resolve<T>(token: InjectionToken<T>): Promise<T> {
    return resolveForDurableObject(
      await this.options.getApplication(),
      this.ctx,
      token,
    );
  }

  /** Accepts upgrades and registers connections for hibernation. */
  public async fetch(request: Request): Promise<Response> {
    const app = await this.ready;

    return runWithEventScopes(
      app,
      {
        request: request as IncomingRequest,
        env: this.env,
        ctx: this.ctx,
      },
      () => {
        if (new URL(request.url).pathname !== this.options.path) {
          return new Response('Not found', { status: 404 });
        }

        if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
          return new Response('WebSocket upgrade required', { status: 426 });
        }

        const pair = new WebSocketPair();

        this.ctx.acceptWebSocket(pair[1], [this.tag]);
        attachDurableObjectContext(pair[1], this.ctx);
        this.options.adapter.connect(this.options.path, pair[1], request);

        return new Response(null, { status: 101, webSocket: pair[0] });
      },
    );
  }

  /** Waits for Nest startup and gateway message handling. */
  public async webSocketMessage(
    socket: WebSocket,
    message: string | ArrayBuffer,
  ): Promise<void> {
    const app = await this.ready;

    await runWithEventScopes(
      app,
      { env: this.env, ctx: this.ctx },
      async () => {
        try {
          await this.options.adapter.message(socket, message);
        } catch (error) {
          if (error instanceof InvalidWebSocketMessageException) {
            socket.close(1007, error.message);

            return;
          }

          this.options.adapter.error(socket, error);
        }
      },
    );
  }

  /** Completes the close handshake and dispatches disconnection hooks. */
  public async webSocketClose(
    socket: WebSocket,
    code: number,
    reason: string,
    _wasClean: boolean,
  ): Promise<void> {
    const app = await this.ready;

    await runWithEventScopes(app, { env: this.env, ctx: this.ctx }, () => {
      try {
        completeWebSocketClose(socket, code, reason);
      } finally {
        this.options.adapter.disconnect(socket, reason);
      }
    });
  }

  /** Reports terminal socket errors and dispatches disconnection hooks. */
  public async webSocketError(
    socket: WebSocket,
    error: unknown,
  ): Promise<void> {
    const app = await this.ready;

    await runWithEventScopes(app, { env: this.env, ctx: this.ctx }, () => {
      // Terminal sockets may already be absent from getWebSockets() on wakeup.
      this.options.adapter.connect(this.options.path, socket);
      this.options.adapter.error(socket, error);
      this.options.adapter.disconnect(socket);
    });
  }
}
