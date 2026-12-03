import type { InjectionToken, ModuleMetadata } from '@nestjs/common';
import type { PoolConfig } from 'pg';
import type { PostgresDataSourceOptions } from 'typeorm/driver/postgres/PostgresDataSourceOptions.js';

/** A checked-out database connection. */
export interface Connection {
  query(text: string, parameters?: unknown[]): Promise<unknown>;
  on?(event: 'error', listener: (error: Error) => void): unknown;
  removeListener?(event: 'error', listener: (error: Error) => void): unknown;
}

export type Release = (error?: Error) => void;

/** The callback-based portion of `pg.Pool` used by the adapter. */
export interface ConnectionPool {
  connect(
    callback: (
      error: Error | undefined,
      connection: Connection | undefined,
      release: Release,
    ) => void,
  ): void;
}

/** A connection pool whose lifecycle can be closed at the end of a scope. */
export interface ClosableConnectionPool extends ConnectionPool {
  end(): Promise<void> | void;
}

export type HyperdriveResolver<Env = unknown> =
  Extract<keyof Env, string> | ((env: Env) => Hyperdrive | undefined);

/** Configures automatic per-event Hyperdrive or custom connection pools. */
export interface ScopedPoolOptions<Env = unknown> {
  /** Binding name or resolver returning the Hyperdrive binding from the event env. */
  hyperdrive?: HyperdriveResolver<Env>;

  /** Options forwarded to `pg.Pool`, excluding `connectionString`. */
  pool?: Omit<PoolConfig, 'connectionString'>;

  /** Custom pool factory; when supplied, the built-in `pg` import is skipped. */
  poolFactory?: (
    connectionString: string,
    env: Env,
  ) => ClosableConnectionPool | Promise<ClosableConnectionPool>;

  /** Controls whether the pool is created on first query (`'lazy'`, default) or scope entry (`'eager'`). */
  poolCreation?: 'lazy' | 'eager';
}

export type BaseTypeOrmOptions = Omit<
  PostgresDataSourceOptions,
  | 'type'
  | 'driver'
  | 'nativeDriver'
  | 'replication'
  | 'installExtensions'
  | 'dropSchema'
  | 'synchronize'
  | 'migrationsRun'
> & {
  autoLoadEntities?: boolean;

  /** Database version used for driver capability checks. Defaults to 12.0. */
  serverVersion?: string;

  /** Default schema in the pool's search path. Defaults to public. */
  searchSchema?: string;
};

/** Configures an application-wide TypeORM data source backed by scoped connection pools. */
export type ScopedDataSourceOptions<Env = unknown> = BaseTypeOrmOptions &
  (
    | {
        /** Existing 0.5.0 API: explicitly supplies the active scoped connection pool. */
        connectionPool: () => ConnectionPool;
        hyperdrive?: never;
        pool?: never;
        poolFactory?: never;
        poolCreation?: never;
      }
    | ({
        connectionPool?: never;
      } & ScopedPoolOptions<Env>)
  );

/** Configures async registration for `CloudflareTypeOrmModule`. */
export interface CloudflareTypeOrmAsyncOptions<Env = unknown> {
  imports?: ModuleMetadata['imports'];
  inject?: InjectionToken[];
  useFactory: (
    ...args: never[]
  ) => Promise<ScopedDataSourceOptions<Env>> | ScopedDataSourceOptions<Env>;
}

/** Overrides connection pool resolution for a manual `CloudflareTypeOrmScope.run()` call. */
export interface CloudflareTypeOrmScopeRunOptions<Env = unknown> {
  /** Caller-owned pool that overrides Hyperdrive and is never closed on scope exit. */
  connectionPool?: ConnectionPool;

  /** Ignores any outer managed scope and creates an independent pool (e.g. for `ctx.waitUntil`). */
  isolated?: boolean;

  /** Explicit environment when running outside `CloudflareRequestContext`. */
  env?: Env;

  /** Explicit execution context when running outside `CloudflareRequestContext`. */
  ctx?: Pick<ExecutionContext, 'waitUntil'>;
}
