import { Controller, Injectable } from '@nestjs/common';
import { EventPattern, MessagePattern } from '@nestjs/microservices';
import { Test } from '@nestjs/testing';
import {
  OnGatewayConnection,
  OnGatewayDisconnect,
  SubscribeMessage,
  WebSocketGateway,
} from '@nestjs/websockets';

import { CloudflareDurableObjectServer } from '../../src/durable-objects/index.js';
import { CLOUDFLARE_EVENT_SCOPES, CloudflareModule } from '../../src/index.js';
import { CLOUDFLARE_TYPEORM_OPTIONS } from '../../src/typeorm/constants.js';
import type { ClosableConnectionPool } from '../../src/typeorm/interfaces/typeorm-options.interface.js';
import { CloudflareTypeOrmScope } from '../../src/typeorm/typeorm-scope.service.js';
import {
  CloudflareWebSocketAdapter,
  CloudflareWebSocketDurableObject,
  CloudflareWebSocketGatewayDurableObject,
} from '../../src/websockets/index.js';

@Injectable()
class ScopeLog {
  public readonly entries: Array<{
    phase: string;
    hasScope: boolean;
    poolId?: number;
  }> = [];

  public readonly closedPoolIds: number[] = [];
  public nextPoolId = 0;
}

async function queryPoolId(scope: CloudflareTypeOrmScope): Promise<number> {
  return new Promise((resolve, reject) => {
    scope.requireConnectionPool().connect((error, connection, release) => {
      if (error || !connection) {
        reject(error ?? new Error('Missing connection'));

        return;
      }

      void connection.query('SELECT 1').then(
        result => {
          release();
          resolve(result as number);
        },
        queryError => {
          release();
          reject(queryError);
        },
      );
    });
  });
}

@WebSocketGateway({ path: '/db-ws' })
class ScopedDbGateway implements OnGatewayConnection, OnGatewayDisconnect {
  constructor(
    private readonly scope: CloudflareTypeOrmScope,
    private readonly log: ScopeLog,
  ) {}

  public handleConnection(): void {
    this.log.entries.push({
      phase: 'connect',
      hasScope: this.scope.hasActiveScope(),
    });
  }

  public handleDisconnect(): void {
    this.log.entries.push({
      phase: 'disconnect',
      hasScope: this.scope.hasActiveScope(),
    });
  }

  @SubscribeMessage('ping-db')
  public async pingDb() {
    const poolId = await queryPoolId(this.scope);

    this.log.entries.push({
      phase: 'ws-message',
      hasScope: this.scope.hasActiveScope(),
      poolId,
    });

    return {
      event: 'pong-db',
      data: { poolId, hasScope: this.scope.hasActiveScope() },
    };
  }
}

@Controller()
class ScopedDbRpcController {
  constructor(
    private readonly scope: CloudflareTypeOrmScope,
    private readonly log: ScopeLog,
  ) {}

  @MessagePattern('rpc-db')
  public async rpcDb() {
    const poolId = await queryPoolId(this.scope);

    this.log.entries.push({
      phase: 'rpc',
      hasScope: this.scope.hasActiveScope(),
      poolId,
    });

    return { poolId, hasScope: this.scope.hasActiveScope() };
  }

  @EventPattern('alarm')
  public async onAlarm(_data?: unknown) {
    const poolId = await queryPoolId(this.scope);

    this.log.entries.push({
      phase: 'alarm',
      hasScope: this.scope.hasActiveScope(),
      poolId,
    });
  }
}

async function createRoomApplication(
  adapter: CloudflareWebSocketAdapter,
  server: CloudflareDurableObjectServer,
) {
  const log = new ScopeLog();

  const module = await Test.createTestingModule({
    imports: [CloudflareModule.forRoot()],
    controllers: [ScopedDbRpcController],
    providers: [
      ScopedDbGateway,
      { provide: ScopeLog, useValue: log },
      {
        provide: CLOUDFLARE_TYPEORM_OPTIONS,
        useValue: {
          poolFactory: (): ClosableConnectionPool => {
            const id = ++log.nextPoolId;

            return {
              connect(callback) {
                callback(
                  undefined,
                  {
                    async query() {
                      return id;
                    },
                  },
                  () => undefined,
                );
              },
              end() {
                log.closedPoolIds.push(id);
              },
            };
          },
        },
      },
      CloudflareTypeOrmScope,
      { provide: CLOUDFLARE_EVENT_SCOPES, useExisting: CloudflareTypeOrmScope },
    ],
  }).compile();

  const app = module.createNestApplication({ logger: false });

  app.useWebSocketAdapter(adapter);
  app.connectMicroservice({ strategy: server }, { inheritAppConfig: true });
  await app.startAllMicroservices();
  await app.init();

  return app;
}

export class TypeOrmHibernatingRoom extends CloudflareWebSocketDurableObject {
  private readonly application: ReturnType<typeof createRoomApplication>;

  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    const adapter = new CloudflareWebSocketAdapter();
    const server = new CloudflareDurableObjectServer();
    const application = createRoomApplication(adapter, server);

    super(ctx, env, {
      adapter,
      path: '/db-ws',
      transport: { server },
      getApplication: () => application,
    });

    this.application = application;
  }

  public async snapshot() {
    const app = await this.application;
    const log = app.get(ScopeLog);

    return {
      entries: [...log.entries],
      closedPoolIds: [...log.closedPoolIds],
      outsideHasScope: app.get(CloudflareTypeOrmScope).hasActiveScope(),
    };
  }
}

export class TypeOrmActiveRoom extends CloudflareWebSocketGatewayDurableObject {
  private readonly application: ReturnType<typeof createRoomApplication>;

  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    const adapter = new CloudflareWebSocketAdapter();
    const server = new CloudflareDurableObjectServer();
    const application = createRoomApplication(adapter, server);

    super(ctx, env, {
      adapter,
      paths: ['/db-ws'],
      transport: { server },
      getApplication: () => application,
    });

    this.application = application;
  }

  public async snapshot() {
    const app = await this.application;
    const log = app.get(ScopeLog);

    return {
      entries: [...log.entries],
      closedPoolIds: [...log.closedPoolIds],
      outsideHasScope: app.get(CloudflareTypeOrmScope).hasActiveScope(),
    };
  }
}
