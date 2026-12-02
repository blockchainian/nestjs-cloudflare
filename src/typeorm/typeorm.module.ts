import { EventEmitter } from 'node:events';

import {
  type DynamicModule,
  forwardRef,
  Global,
  Module,
  type Provider,
  type Type,
} from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { DataSource, type DataSourceOptions } from 'typeorm';
import type { PostgresDataSourceOptions } from 'typeorm/driver/postgres/PostgresDataSourceOptions.js';

import { CLOUDFLARE_EVENT_SCOPES } from '../constants.js';
import { CLOUDFLARE_TYPEORM_OPTIONS } from './constants.js';
import type {
  CloudflareTypeOrmAsyncOptions,
  Connection,
  ConnectionPool,
  Release,
  ScopedDataSourceOptions,
} from './interfaces/typeorm-options.interface.js';
import { CloudflareTypeOrmScope } from './typeorm-scope.service.js';

export type {
  Connection,
  ConnectionPool,
  ScopedDataSourceOptions,
} from './interfaces/typeorm-options.interface.js';

interface DriverMetadata {
  serverVersion: string;
  searchSchema: string;
}

const driverMetadata = new WeakMap<DataSourceOptions, DriverMetadata>();

function buildDataSourceOptions<Env>(
  resolvedOptions: ScopedDataSourceOptions<Env>,
  scope: CloudflareTypeOrmScope<Env>,
): PostgresDataSourceOptions & { autoLoadEntities?: boolean } {
  const {
    connectionPool,
    hyperdrive: _hyperdrive,
    pool: _pool,
    poolFactory: _poolFactory,
    poolCreation: _poolCreation,
    autoLoadEntities,
    serverVersion = '12.0',
    searchSchema = 'public',
    ...typeOrmOptions
  } = resolvedOptions;

  const poolAccessor = connectionPool ?? (() => scope.requireConnectionPool());

  const dataSourceOptions: PostgresDataSourceOptions & {
    autoLoadEntities?: boolean;
  } = {
    ...typeOrmOptions,
    autoLoadEntities,
    type: 'postgres',
    driver: {
      Pool: class extends ScopedConnectionPool {
        constructor() {
          super(poolAccessor);
        }
      },
    },
    replication: undefined,
    installExtensions: false,
    dropSchema: false,
    synchronize: false,
    migrationsRun: false,
  };

  driverMetadata.set(dataSourceOptions, { serverVersion, searchSchema });

  return dataSourceOptions;
}

function createBootstrapModule(): Type {
  @Module({
    imports: [
      TypeOrmModule.forRootAsync({
        inject: [CLOUDFLARE_TYPEORM_OPTIONS, CloudflareTypeOrmScope],
        useFactory: (
          resolvedOptions: ScopedDataSourceOptions<unknown>,
          scope: CloudflareTypeOrmScope<unknown>,
        ) => buildDataSourceOptions(resolvedOptions, scope),
        dataSourceFactory: (resolvedOptions?: DataSourceOptions) => {
          if (!resolvedOptions) {
            throw new Error('Missing TypeORM data source options');
          }

          const metadata = driverMetadata.get(resolvedOptions);
          const dataSource = new DataSource(resolvedOptions);

          // Seed the metadata the driver would otherwise query at startup.
          Object.assign(dataSource.driver, {
            version: metadata?.serverVersion ?? '12.0',
            database: dataSource.driver.database || 'postgres',
            searchSchema: metadata?.searchSchema ?? 'public',
          });

          return dataSource.initialize();
        },
      }),
    ],
  })
  class TypeOrmBootstrapModule {}

  return TypeOrmBootstrapModule;
}

/**
 * Registers the default database DataSource, EntityManager, and scoped pool manager in Nest.
 *
 * @publicApi
 */
@Global()
@Module({})
export class CloudflareTypeOrmModule {
  /** Register once in the application root, including from a module decorator. */
  public static forRoot<Env = Cloudflare.Env>(
    options: ScopedDataSourceOptions<Env>,
  ): DynamicModule {
    let bootstrapModule: Type | undefined;

    const hasExplicitConnectionPool =
      typeof options.connectionPool === 'function';

    const providers: Provider[] = [
      { provide: CLOUDFLARE_TYPEORM_OPTIONS, useValue: options },
      CloudflareTypeOrmScope,
    ];

    const exports: Array<symbol | Type> = [
      CLOUDFLARE_TYPEORM_OPTIONS,
      CloudflareTypeOrmScope,
    ];

    if (!hasExplicitConnectionPool) {
      providers.push({
        provide: CLOUDFLARE_EVENT_SCOPES,
        useExisting: CloudflareTypeOrmScope,
      });

      exports.push(CLOUDFLARE_EVENT_SCOPES);
    }

    return {
      module: CloudflareTypeOrmModule,
      imports: [
        // Nest resolves this during scanning, when forRootAsync may generate its
        // module ID. The forward reference resolves to a stable module class.
        forwardRef(() => (bootstrapModule ??= createBootstrapModule())),
      ],
      providers,
      exports,
    };
  }

  /** Registers the scoped TypeORM data source asynchronously from Nest providers. */
  public static forRootAsync<Env = Cloudflare.Env>(
    options: CloudflareTypeOrmAsyncOptions<Env>,
  ): DynamicModule {
    let bootstrapModule: Type | undefined;

    return {
      module: CloudflareTypeOrmModule,
      imports: [
        ...(options.imports ?? []),
        forwardRef(() => (bootstrapModule ??= createBootstrapModule())),
      ],
      providers: [
        {
          provide: CLOUDFLARE_TYPEORM_OPTIONS,
          inject: options.inject ?? [],
          useFactory: options.useFactory,
        },
        CloudflareTypeOrmScope,
        {
          provide: CLOUDFLARE_EVENT_SCOPES,
          useExisting: CloudflareTypeOrmScope,
        },
      ],
      exports: [
        CLOUDFLARE_TYPEORM_OPTIONS,
        CloudflareTypeOrmScope,
        CLOUDFLARE_EVENT_SCOPES,
      ],
    };
  }
}

/** Takes a connection from the active scoped connection pool on the first query. */
class ScopedConnectionPool extends EventEmitter {
  constructor(private readonly connectionPool: () => ConnectionPool) {
    super();
  }

  connect(
    callback: (
      error: undefined,
      connection: Connection,
      release: Release,
    ) => void,
  ): void {
    let acquired:
      Promise<{ connection: Connection; close: Release }> | undefined;

    let released = false;
    const events = new EventEmitter();
    const onError = (error: Error) => events.emit('error', error);

    const release: Release = error => {
      if (released) {
        return;
      }

      released = true;

      void acquired?.then(
        ({ close }) => close(error),
        () => undefined,
      );
    };

    events.on('error', release);

    callback(
      undefined,
      Object.assign(events, {
        query: async (text: string, parameters?: unknown[]) => {
          if (released) {
            throw new Error('Database connection has been released');
          }

          acquired ??= new Promise((resolve, reject) => {
            this.connectionPool().connect((error, connection, done) => {
              if (error || !connection) {
                reject(
                  error ??
                    new Error('Scoped connection pool returned no connection'),
                );

                return;
              }

              connection.on?.('error', onError);

              resolve({
                connection,
                close: error => {
                  connection.removeListener?.('error', onError);
                  done(error);
                },
              });
            });
          });

          const { connection } = await acquired;

          if (released) {
            throw new Error('Database connection has been released');
          }

          return connection.query(text, parameters);
        },
      }),
      release,
    );
  }

  /** The caller owns and closes the scoped connection pool. */
  end(callback: () => void): void {
    callback();
  }
}
