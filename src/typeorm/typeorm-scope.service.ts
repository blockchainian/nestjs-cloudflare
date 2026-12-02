import { AsyncLocalStorage } from 'node:async_hooks';

import { Inject, Injectable, Optional } from '@nestjs/common';
import type { PoolConfig } from 'pg';

import { CLOUDFLARE_ENV } from '../constants.js';
import type { CloudflareEventScope } from '../worker/event-scope.js';
import {
  CloudflareRequestContext,
  type CloudflareRequestContextValue,
} from '../worker/request-context.js';
import { CLOUDFLARE_TYPEORM_OPTIONS } from './constants.js';
import type {
  ClosableConnectionPool,
  CloudflareTypeOrmScopeRunOptions,
  ConnectionPool,
  HyperdriveResolver,
  ScopedDataSourceOptions,
} from './interfaces/typeorm-options.interface.js';

interface ActiveDatabaseScope {
  readonly ownedByCaller: boolean;
  getPool(): ConnectionPool;
}

type PgPoolConstructor = new (config?: PoolConfig) => ClosableConnectionPool;

let cachedPgPool: Promise<PgPoolConstructor> | undefined;

function loadPgPool(): Promise<PgPoolConstructor> {
  cachedPgPool ??= import('pg').then(
    module => module.Pool as unknown as PgPoolConstructor,
  );

  return cachedPgPool;
}

function resolveHyperdrive<Env>(
  resolver: HyperdriveResolver<Env> | undefined,
  env: Env | undefined,
): Hyperdrive | undefined {
  if (!resolver || !env || typeof env !== 'object') {
    return undefined;
  }

  if (typeof resolver === 'function') {
    return resolver(env);
  }

  const binding: unknown = Reflect.get(env, resolver);

  if (
    typeof binding === 'object' &&
    binding !== null &&
    'connectionString' in binding &&
    typeof (binding as { connectionString: unknown }).connectionString ===
      'string'
  ) {
    return binding as Hyperdrive;
  }

  return undefined;
}

function closeManagedPool(
  pool: ClosableConnectionPool,
  ctx: Pick<ExecutionContext, 'waitUntil'> | undefined,
): Promise<void> | undefined {
  const endResult = Promise.resolve(pool.end());

  if (ctx) {
    ctx.waitUntil(endResult);

    return undefined;
  }

  return endResult;
}

/**
 * Manages per-event scoped connection pools backed by Hyperdrive or caller-owned pools.
 *
 * @publicApi
 */
@Injectable()
export class CloudflareTypeOrmScope<
  Env = unknown,
> implements CloudflareEventScope {
  private readonly storage = new AsyncLocalStorage<ActiveDatabaseScope>();

  constructor(
    @Inject(CLOUDFLARE_TYPEORM_OPTIONS)
    private readonly options: ScopedDataSourceOptions<Env>,
    @Optional()
    private readonly requestContext?: CloudflareRequestContext<Env>,
    @Optional()
    @Inject(CLOUDFLARE_ENV)
    private readonly fallbackEnv?: Env,
  ) {}

  /** Executes `callback` within a database pool scope, reusing an outer scope unless `isolated` is true. */
  public run<T>(
    callback: () => Promise<T> | T,
    options?: CloudflareTypeOrmScopeRunOptions<Env>,
  ): Promise<T>;

  public run<T>(
    context: CloudflareRequestContextValue<Env>,
    callback: () => Promise<T> | T,
  ): Promise<T>;

  public async run<T>(
    callbackOrContext:
      (() => Promise<T> | T) | CloudflareRequestContextValue<Env>,
    optionsOrCallback?:
      CloudflareTypeOrmScopeRunOptions<Env> | (() => Promise<T> | T),
  ): Promise<T> {
    const isEventScopeCall = typeof callbackOrContext !== 'function';

    const callback = isEventScopeCall
      ? (optionsOrCallback as () => Promise<T> | T)
      : callbackOrContext;

    const options: CloudflareTypeOrmScopeRunOptions<Env> = isEventScopeCall
      ? { env: callbackOrContext.env, ctx: callbackOrContext.ctx }
      : ((optionsOrCallback as
          CloudflareTypeOrmScopeRunOptions<Env> | undefined) ?? {});

    const activeRequestContext = this.requestContext?.tryGet();
    const env = options.env ?? activeRequestContext?.env ?? this.fallbackEnv;
    const ctx = options.ctx ?? activeRequestContext?.ctx;

    if (options.connectionPool) {
      const explicitPool = options.connectionPool;

      return await this.storage.run(
        {
          ownedByCaller: true,
          getPool: () => explicitPool,
        },
        callback,
      );
    }

    const outerScope = this.storage.getStore();

    if (outerScope) {
      if (!options.isolated) {
        return await callback();
      }

      if (outerScope.ownedByCaller && !this.canCreateIsolatedPool(env)) {
        return await callback();
      }
    }

    if (
      this.options.connectionPool &&
      !this.options.hyperdrive &&
      !this.options.poolFactory
    ) {
      return await callback();
    }

    return this.runManagedScope(callback, env, ctx);
  }

  /** Returns the active scoped connection pool, or `undefined` outside a scope. */
  public getConnectionPool(): ConnectionPool | undefined {
    return this.storage.getStore()?.getPool();
  }

  /** Returns whether a database pool scope is currently active on the async call chain. */
  public hasActiveScope(): boolean {
    return this.storage.getStore() !== undefined;
  }

  /** @internal */
  public requireConnectionPool(): ConnectionPool {
    if (this.options.connectionPool && !this.storage.getStore()) {
      return this.options.connectionPool();
    }

    const pool = this.getConnectionPool();

    if (!pool) {
      throw new Error('No scoped connection pool is active');
    }

    return pool;
  }

  private canCreateIsolatedPool(env: Env | undefined): boolean {
    if (this.options.hyperdrive) {
      return resolveHyperdrive(this.options.hyperdrive, env) !== undefined;
    }

    return Boolean(this.options.poolFactory);
  }

  private async runManagedScope<T>(
    callback: () => Promise<T> | T,
    env: Env | undefined,
    ctx: Pick<ExecutionContext, 'waitUntil'> | undefined,
  ): Promise<T> {
    const poolCreation = this.options.poolCreation ?? 'lazy';

    if (poolCreation === 'eager') {
      const pool = await this.createPool(env);

      try {
        return await this.storage.run(
          {
            ownedByCaller: false,
            getPool: () => pool,
          },
          callback,
        );
      } finally {
        const closing = closeManagedPool(pool, ctx);

        if (closing) {
          await closing;
        }
      }
    }

    let poolPromise: Promise<ClosableConnectionPool> | undefined;
    let resolvedPool: ClosableConnectionPool | undefined;

    const ensurePool = (): Promise<ClosableConnectionPool> => {
      if (!poolPromise) {
        poolPromise = this.createPool(env).then(created => {
          resolvedPool = created;

          return created;
        });

        // Prevent unhandled rejection if the scope exits before connect() settles.
        poolPromise.catch(() => undefined);
      }

      return poolPromise;
    };

    const lazyPool: ConnectionPool = {
      connect(connectCallback) {
        void ensurePool().then(
          pool => pool.connect(connectCallback),
          error =>
            connectCallback(
              error instanceof Error ? error : new Error(String(error)),
              undefined,
              () => undefined,
            ),
        );
      },
    };

    try {
      return await this.storage.run(
        {
          ownedByCaller: false,
          getPool: () => resolvedPool ?? lazyPool,
        },
        callback,
      );
    } finally {
      if (resolvedPool) {
        const closing = closeManagedPool(resolvedPool, ctx);

        if (closing) {
          await closing;
        }
      } else if (poolPromise) {
        const pendingClose = poolPromise.then(
          pool => pool.end(),
          () => undefined,
        );

        if (ctx) {
          ctx.waitUntil(pendingClose);
        } else {
          await pendingClose;
        }
      }
    }
  }

  private async createPool(
    env: Env | undefined,
  ): Promise<ClosableConnectionPool> {
    let connectionString = '';

    if (this.options.hyperdrive) {
      const hyperdrive = resolveHyperdrive(this.options.hyperdrive, env);

      if (!hyperdrive) {
        const target =
          typeof this.options.hyperdrive === 'string'
            ? ` "${this.options.hyperdrive}"`
            : '';

        throw new Error(
          `Hyperdrive binding${target} is unavailable for scoped TypeORM connection pool`,
        );
      }

      connectionString = hyperdrive.connectionString;
    }

    if (this.options.poolFactory) {
      return this.options.poolFactory(connectionString, env as Env);
    }

    if (!this.options.hyperdrive) {
      throw new Error(
        'Configure hyperdrive or poolFactory, or pass connectionPool to CloudflareTypeOrmScope.run()',
      );
    }

    const PoolConstructor = await loadPgPool();

    return new PoolConstructor({
      ...this.options.pool,
      connectionString,
    });
  }
}
