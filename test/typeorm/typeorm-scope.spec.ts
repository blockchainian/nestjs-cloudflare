import { Controller, Get, Injectable } from '@nestjs/common';
import { EventPattern } from '@nestjs/microservices';
import { ExpressAdapter } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import {
  createExecutionContext,
  createMessageBatch,
  createScheduledController,
  runInDurableObject,
  waitOnExecutionContext,
} from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { firstValueFrom } from 'rxjs';
import { describe, expect, it } from 'vitest';

import {
  CloudflareDurableObjectClient,
  CloudflareDurableObjectRecordBuilder,
} from '../../src/durable-objects/index.js';
import {
  CLOUDFLARE_EVENT_SCOPES,
  CloudflareModule,
  CloudflareRequestContext,
  createWorker,
} from '../../src/index.js';
import { CloudflareQueueServer } from '../../src/queue/index.js';
import {
  CloudflareCron,
  CloudflareScheduleModule,
} from '../../src/schedule/index.js';
import { CLOUDFLARE_TYPEORM_OPTIONS } from '../../src/typeorm/constants.js';
import type {
  ClosableConnectionPool,
  ScopedDataSourceOptions,
} from '../../src/typeorm/interfaces/typeorm-options.interface.js';
import { CloudflareTypeOrmScope } from '../../src/typeorm/typeorm-scope.service.js';
import type {
  TypeOrmActiveRoom,
  TypeOrmHibernatingRoom,
} from './durable-scope-rooms.js';

interface TestEnv {
  HYPERDRIVE?: Hyperdrive;
  ENABLE_CRON?: string;
}

interface PoolRecord {
  id: number;
  connectionString: string;
  closed: boolean;
  pool: ClosableConnectionPool;
}

function createFakeHyperdrive(connectionString: string): Hyperdrive {
  return { connectionString } as Hyperdrive;
}

function incomingRequest(
  path: string,
): Request<unknown, IncomingRequestCfProperties> {
  return new Request(`https://worker.test${path}`) as Request<
    unknown,
    IncomingRequestCfProperties
  >;
}

function queryPool<Env>(scope: CloudflareTypeOrmScope<Env>): Promise<number> {
  return new Promise((resolve, reject) => {
    scope.requireConnectionPool().connect((error, connection, release) => {
      if (error || !connection) {
        reject(error ?? new Error('Missing connection'));

        return;
      }

      void connection.query('SELECT 1').then(
        value => {
          release();
          resolve(value as number);
        },
        queryError => {
          release();
          reject(queryError);
        },
      );
    });
  });
}

describe('CloudflareTypeOrmScope in workerd', () => {
  it('supports lazy pool creation across HTTP, skips pool creation on non-DB routes, and supports eager mode', async () => {
    const pools: PoolRecord[] = [];
    const events: string[] = [];

    @Controller()
    class HttpController {
      constructor(private readonly scope: CloudflareTypeOrmScope<TestEnv>) {}

      @Get('health')
      health() {
        return {
          hasScope: this.scope.hasActiveScope(),
        };
      }

      @Get('query')
      async query() {
        const id = await queryPool(this.scope);
        const activePool = this.scope.getConnectionPool();

        return {
          id,
          matchesUnderlying: activePool === pools[id - 1]?.pool,
        };
      }
    }

    const createTestWorker = async (poolCreation: 'lazy' | 'eager') => {
      const options: ScopedDataSourceOptions<TestEnv> = {
        hyperdrive: 'HYPERDRIVE',
        poolCreation,
        poolFactory: connectionString => {
          const id = pools.length + 1;

          events.push(`create:${id}`);

          const pool: ClosableConnectionPool = {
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
              record.closed = true;
              events.push(`close:${id}`);
            },
          };

          const record: PoolRecord = {
            id,
            connectionString,
            closed: false,
            pool,
          };

          pools.push(record);

          return pool;
        },
      };

      const worker = createWorker<TestEnv>(async () => {
        const module = await Test.createTestingModule({
          imports: [CloudflareModule.forRoot()],
          controllers: [HttpController],
          providers: [
            { provide: CLOUDFLARE_TYPEORM_OPTIONS, useValue: options },
            CloudflareTypeOrmScope,
            {
              provide: CLOUDFLARE_EVENT_SCOPES,
              useExisting: CloudflareTypeOrmScope,
            },
          ],
        }).compile();

        return module.createNestApplication(new ExpressAdapter(), {
          logger: false,
        });
      });

      return worker;
    };

    const lazyWorker = await createTestWorker('lazy');

    try {
      const testEnv: TestEnv = {
        HYPERDRIVE: createFakeHyperdrive('postgres://lazy.test/db'),
      };

      const healthCtx = createExecutionContext();

      const healthRes = await lazyWorker.fetch(
        incomingRequest('/health'),
        testEnv,
        healthCtx,
      );

      await waitOnExecutionContext(healthCtx);

      expect(await healthRes.json()).toEqual({ hasScope: true });
      expect(pools).toHaveLength(0);
      expect(events).toEqual([]);

      const queryCtx = createExecutionContext();

      const queryRes = await lazyWorker.fetch(
        incomingRequest('/query'),
        testEnv,
        queryCtx,
      );

      await waitOnExecutionContext(queryCtx);

      expect(await queryRes.json()).toEqual({ id: 1, matchesUnderlying: true });
      expect(pools).toHaveLength(1);
      expect(pools[0].connectionString).toBe('postgres://lazy.test/db');
      expect(pools[0].closed).toBe(true);
      expect(events).toEqual(['create:1', 'close:1']);
    } finally {
      await (await lazyWorker.getApplication()).close();
    }

    const eagerWorker = await createTestWorker('eager');

    try {
      const eagerCtx = createExecutionContext();

      const eagerRes = await eagerWorker.fetch(
        incomingRequest('/health'),
        { HYPERDRIVE: createFakeHyperdrive('postgres://eager.test/db') },
        eagerCtx,
      );

      await waitOnExecutionContext(eagerCtx);

      expect(await eagerRes.json()).toEqual({ hasScope: true });
      expect(pools).toHaveLength(2);
      expect(pools[1].closed).toBe(true);
      expect(events).toEqual(['create:1', 'close:1', 'create:2', 'close:2']);
    } finally {
      await (await eagerWorker.getApplication()).close();
    }
  });

  it('scopes scheduled jobs and skips pool creation when module schedule is disabled', async () => {
    const pools: PoolRecord[] = [];
    const seenIds: number[] = [];

    @Injectable()
    class Jobs {
      constructor(private readonly scope: CloudflareTypeOrmScope<TestEnv>) {}

      @CloudflareCron<TestEnv>('5 * * * *')
      async run() {
        seenIds.push(await queryPool(this.scope));
      }
    }

    const worker = createWorker<TestEnv>(async () => {
      const options: ScopedDataSourceOptions<TestEnv> = {
        hyperdrive: 'HYPERDRIVE',
        poolFactory: connectionString => {
          const id = pools.length + 1;

          const pool: ClosableConnectionPool = {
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
              record.closed = true;
            },
          };

          const record: PoolRecord = {
            id,
            connectionString,
            closed: false,
            pool,
          };

          pools.push(record);

          return pool;
        },
      };

      const module = await Test.createTestingModule({
        imports: [
          CloudflareModule.forRoot(),
          CloudflareScheduleModule.forRoot<TestEnv>({
            enabled: eventEnv => eventEnv.ENABLE_CRON !== 'false',
          }),
        ],
        providers: [
          Jobs,
          { provide: CLOUDFLARE_TYPEORM_OPTIONS, useValue: options },
          CloudflareTypeOrmScope,
          {
            provide: CLOUDFLARE_EVENT_SCOPES,
            useExisting: CloudflareTypeOrmScope,
          },
        ],
      }).compile();

      return module.createNestApplication({ logger: false });
    });

    try {
      const disabledCtx = createExecutionContext();

      await worker.scheduled(
        createScheduledController({ cron: '5 * * * *' }),
        {
          ENABLE_CRON: 'false',
          HYPERDRIVE: createFakeHyperdrive('postgres://cron.test/db'),
        },
        disabledCtx,
      );

      await waitOnExecutionContext(disabledCtx);

      expect(pools).toHaveLength(0);

      const enabledCtx = createExecutionContext();

      await worker.scheduled(
        createScheduledController({ cron: '5 * * * *' }),
        {
          ENABLE_CRON: 'true',
          HYPERDRIVE: createFakeHyperdrive('postgres://cron.test/db'),
        },
        enabledCtx,
      );

      await waitOnExecutionContext(enabledCtx);

      expect(seenIds).toEqual([1]);
      expect(pools).toHaveLength(1);
      expect(pools[0].closed).toBe(true);
    } finally {
      await (await worker.getApplication()).close();
    }
  });

  it('preserves queue ack/close and close/retryAll ordering via synchronous finally waitUntil', async () => {
    const order: string[] = [];

    @Controller()
    class QueueController {
      constructor(private readonly scope: CloudflareTypeOrmScope<TestEnv>) {}

      @EventPattern('jobs')
      async handle(payload: { fail?: boolean }) {
        await queryPool(this.scope);

        if (payload.fail) {
          throw new Error('Queue processing failed');
        }
      }
    }

    const worker = createWorker<TestEnv>(
      async () => {
        const options: ScopedDataSourceOptions<TestEnv> = {
          hyperdrive: 'HYPERDRIVE',
          poolFactory: () => ({
            connect(callback) {
              callback(
                undefined,
                {
                  async query() {
                    return 1;
                  },
                },
                () => undefined,
              );
            },
            end() {
              order.push('close');
            },
          }),
        };

        const module = await Test.createTestingModule({
          imports: [CloudflareModule.forRoot()],
          controllers: [QueueController],
          providers: [
            { provide: CLOUDFLARE_TYPEORM_OPTIONS, useValue: options },
            CloudflareTypeOrmScope,
            {
              provide: CLOUDFLARE_EVENT_SCOPES,
              useExisting: CloudflareTypeOrmScope,
            },
          ],
        }).compile();

        const app = module.createNestApplication(new ExpressAdapter(), {
          logger: false,
        });

        app.connectMicroservice(
          { strategy: new CloudflareQueueServer() },
          { inheritAppConfig: true },
        );

        return app;
      },
      {
        around: {
          async queue(batch, _env, _ctx, next) {
            try {
              await next();
            } catch {
              batch.retryAll();
            }
          },
        },
      },
    );

    try {
      const okBatch = createMessageBatch('jobs', [
        {
          id: 'm1',
          timestamp: new Date(),
          attempts: 1,
          body: { fail: false },
        },
      ]);

      const originalAck = okBatch.messages[0].ack.bind(okBatch.messages[0]);

      Object.defineProperty(okBatch.messages[0], 'ack', {
        value: () => {
          order.push('ack');
          originalAck();
        },
      });

      const okCtx = createExecutionContext();

      await worker.queue(
        okBatch,
        { HYPERDRIVE: createFakeHyperdrive('postgres://queue.test/db') },
        okCtx,
      );

      await waitOnExecutionContext(okCtx);

      expect(order).toEqual(['ack', 'close']);

      order.length = 0;

      const failBatch = createMessageBatch('jobs', [
        {
          id: 'm2',
          timestamp: new Date(),
          attempts: 1,
          body: { fail: true },
        },
      ]);

      Object.defineProperty(failBatch, 'retryAll', {
        value: () => {
          order.push('retryAll');
        },
      });

      // Trigger a query before failing inside a custom queue fallback/handler
      // by dispatching a normal batch whose around/queue error path invokes retryAll.
      const errorQueueWorker = createWorker<TestEnv>(
        async () => {
          const options: ScopedDataSourceOptions<TestEnv> = {
            hyperdrive: 'HYPERDRIVE',
            poolFactory: () => ({
              connect(callback) {
                callback(
                  undefined,
                  {
                    async query() {
                      return 1;
                    },
                  },
                  () => undefined,
                );
              },
              end() {
                order.push('close');
              },
            }),
          };

          const module = await Test.createTestingModule({
            imports: [CloudflareModule.forRoot()],
            providers: [
              { provide: CLOUDFLARE_TYPEORM_OPTIONS, useValue: options },
              CloudflareTypeOrmScope,
              {
                provide: CLOUDFLARE_EVENT_SCOPES,
                useExisting: CloudflareTypeOrmScope,
              },
            ],
          }).compile();

          return module.createNestApplication(new ExpressAdapter(), {
            logger: false,
          });
        },
        {
          around: {
            async queue(batch, _env, _ctx, next) {
              try {
                await next();
              } catch {
                batch.retryAll();
              }
            },
          },
          fallback: {
            async queue() {
              const app = await errorQueueWorker.getApplication();

              await queryPool(app.get(CloudflareTypeOrmScope));

              throw new Error('Force retryAll');
            },
          },
        },
      );

      try {
        const failCtx = createExecutionContext();

        await errorQueueWorker.queue(
          failBatch,
          { HYPERDRIVE: createFakeHyperdrive('postgres://queue.test/db') },
          failCtx,
        );

        await waitOnExecutionContext(failCtx);

        expect(order).toEqual(['close', 'retryAll']);
      } finally {
        await (await errorQueueWorker.getApplication()).close();
      }
    } finally {
      await (await worker.getApplication()).close();
    }
  });

  it('isolates background ctx.waitUntil tasks with isolated: true and falls back to caller test pool', async () => {
    const pools: PoolRecord[] = [];
    let releaseBackground!: () => void;

    const backgroundGate = new Promise<void>(resolve => {
      releaseBackground = resolve;
    });

    let backgroundPromise:
      Promise<{ id: number; outerClosed: boolean }> | undefined;

    @Controller()
    class BackgroundController {
      constructor(
        private readonly scope: CloudflareTypeOrmScope<TestEnv>,
        private readonly requestContext: CloudflareRequestContext<TestEnv>,
      ) {}

      @Get('background')
      async trigger() {
        const outerId = await queryPool(this.scope);

        const ctx =
          this.requestContext.getExecutionContext() as ExecutionContext;

        backgroundPromise = this.scope.run(
          async () => {
            const innerId = await queryPool(this.scope);

            await backgroundGate;

            return {
              id: innerId,
              outerClosed: pools[outerId - 1].closed,
            };
          },
          { isolated: true },
        );

        ctx.waitUntil(backgroundPromise);

        return { outerId };
      }
    }

    const worker = createWorker<TestEnv>(async () => {
      const options: ScopedDataSourceOptions<TestEnv> = {
        hyperdrive: 'HYPERDRIVE',
        poolFactory: connectionString => {
          const id = pools.length + 1;

          const pool: ClosableConnectionPool = {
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
              record.closed = true;
            },
          };

          const record: PoolRecord = {
            id,
            connectionString,
            closed: false,
            pool,
          };

          pools.push(record);

          return pool;
        },
      };

      const module = await Test.createTestingModule({
        imports: [CloudflareModule.forRoot()],
        controllers: [BackgroundController],
        providers: [
          { provide: CLOUDFLARE_TYPEORM_OPTIONS, useValue: options },
          CloudflareTypeOrmScope,
          {
            provide: CLOUDFLARE_EVENT_SCOPES,
            useExisting: CloudflareTypeOrmScope,
          },
        ],
      }).compile();

      return module.createNestApplication(new ExpressAdapter(), {
        logger: false,
      });
    });

    try {
      const ctx = createExecutionContext();

      const res = await worker.fetch(
        incomingRequest('/background'),
        { HYPERDRIVE: createFakeHyperdrive('postgres://bg.test/db') },
        ctx,
      );

      expect(await res.json()).toEqual({ outerId: 1 });
      expect(pools[0].closed).toBe(true);
      expect(pools[1].closed).toBe(false);

      releaseBackground();

      expect(await backgroundPromise).toEqual({ id: 2, outerClosed: true });

      await waitOnExecutionContext(ctx);

      expect(pools[1].closed).toBe(true);

      // Caller-owned test pool without HYPERDRIVE reuses outer pool on isolated: true.
      let callerEnded = 0;

      const callerPool: ClosableConnectionPool = {
        connect(callback) {
          callback(
            undefined,
            {
              async query() {
                return 777;
              },
            },
            () => undefined,
          );
        },
        end() {
          callerEnded++;
        },
      };

      const app = await worker.getApplication();
      const scope = app.get(CloudflareTypeOrmScope);

      const fallbackId = await scope.run(
        () => scope.run(() => queryPool(scope), { isolated: true }),
        { connectionPool: callerPool, env: {} },
      );

      expect(fallbackId).toBe(777);
      expect(callerEnded).toBe(0);
    } finally {
      releaseBackground();
      await (await worker.getApplication()).close();
    }
  });

  it.each(['TYPEORM_HIBERNATING', 'TYPEORM_ACTIVE'] as const)(
    'automatically wraps Durable Object WebSocket, RPC, and alarm events in %s',
    async binding => {
      const namespaces = env as unknown as {
        TYPEORM_HIBERNATING: DurableObjectNamespace<TypeOrmHibernatingRoom>;
        TYPEORM_ACTIVE: DurableObjectNamespace<TypeOrmActiveRoom>;
      };

      const stub = namespaces[binding].getByName(`${binding}-room`);

      const response = await stub.fetch('https://worker.test/db-ws', {
        headers: { Upgrade: 'websocket' },
      });

      const socket = response.webSocket;

      if (!socket) {
        throw new Error('Expected WebSocket upgrade');
      }

      socket.accept();

      try {
        const wsReply = new Promise<Record<string, unknown>>(resolve => {
          socket.addEventListener(
            'message',
            event =>
              resolve(
                JSON.parse(String(event.data)) as Record<string, unknown>,
              ),
            { once: true },
          );
        });

        socket.send(JSON.stringify({ event: 'ping-db' }));

        expect(await wsReply).toEqual({
          event: 'pong-db',
          data: { poolId: 1, hasScope: true },
        });

        const client = new CloudflareDurableObjectClient({
          namespace: namespaces[binding] as unknown as DurableObjectNamespace,
        });

        const record = new CloudflareDurableObjectRecordBuilder(null)
          .setOptions({ name: `${binding}-room` })
          .build();

        const rpcReply = await firstValueFrom(client.send('rpc-db', record));

        expect(rpcReply).toEqual({ poolId: 2, hasScope: true });

        await runInDurableObject(stub, async instance => {
          await instance.alarm();
        });
      } finally {
        const closed = new Promise<void>(resolve => {
          socket.addEventListener('close', () => resolve(), { once: true });
        });

        socket.close(1000, 'done');
        await closed;
      }

      const snapshot = await stub.snapshot();

      expect(snapshot.outsideHasScope).toBe(false);

      expect(snapshot.entries).toEqual(
        expect.arrayContaining([
          { phase: 'connect', hasScope: true },
          { phase: 'ws-message', hasScope: true, poolId: 1 },
          { phase: 'rpc', hasScope: true, poolId: 2 },
          { phase: 'alarm', hasScope: true, poolId: 3 },
          { phase: 'disconnect', hasScope: true },
        ]),
      );

      expect(snapshot.closedPoolIds).toEqual([1, 2, 3]);
    },
  );
});
