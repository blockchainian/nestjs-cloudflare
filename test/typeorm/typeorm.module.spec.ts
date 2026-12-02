import 'reflect-metadata';

import { type DynamicModule } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { DataSource } from 'typeorm';
import { describe, expect, it } from 'vitest';

import {
  CloudflareTypeOrmModule,
  CloudflareTypeOrmScope,
  type ConnectionPool,
  SnakeNamingStrategy,
} from '../../src/typeorm/index.js';

function createApplication(connectionPool: () => ConnectionPool) {
  return NestFactory.createApplicationContext(
    CloudflareTypeOrmModule.forRoot({ connectionPool }),
    { abortOnError: false, logger: false },
  );
}

describe('CloudflareTypeOrmModule', () => {
  it('initializes and can open and release an idle runner without an active scoped connection pool', async () => {
    const app = await createApplication(() => {
      throw new Error('No scoped connection pool is active');
    });

    const dataSource = app.get(DataSource);

    try {
      expect(dataSource.isInitialized).toBe(true);

      expect(dataSource.options).toMatchObject({
        installExtensions: false,
        synchronize: false,
        migrationsRun: false,
      });

      expect(dataSource.driver).toEqual(
        expect.objectContaining({
          version: expect.any(String),
          database: expect.any(String),
          searchSchema: expect.any(String),
        }),
      );

      const runner = dataSource.createQueryRunner();

      await runner.connect();
      await runner.release();
    } finally {
      await app.close();
    }
  });

  it('takes a connection at the first query and releases it with the runner', async () => {
    let scopedConnectionPoolActive = false;
    let acquisitions = 0;
    let releases = 0;

    const app = await createApplication(() => {
      if (!scopedConnectionPoolActive) {
        throw new Error('No scoped connection pool is active');
      }

      return {
        connect(callback) {
          acquisitions++;

          callback(
            undefined,
            {
              async query(_text, parameters) {
                return {
                  command: 'SELECT',
                  rows: [{ value: parameters?.[0] }],
                  rowCount: 1,
                };
              },
            },
            () => {
              releases++;
            },
          );
        },
      };
    });

    const dataSource = app.get(DataSource);

    const runner = dataSource.createQueryRunner();

    try {
      await runner.connect();

      expect(acquisitions).toBe(0);

      scopedConnectionPoolActive = true;

      await expect(runner.query('SELECT $1 AS value', [1])).resolves.toEqual([
        { value: 1 },
      ]);

      await expect(runner.query('SELECT $1 AS value', [2])).resolves.toEqual([
        { value: 2 },
      ]);

      expect(acquisitions).toBe(1);
      expect(releases).toBe(0);

      await runner.release();
      await runner.release();

      expect(releases).toBe(1);
    } finally {
      await runner.release();
      await app.close();
    }
  });

  it('creates and closes pools via forRootAsync and poolFactory without loading pg', async () => {
    const events: string[] = [];

    const configModule: DynamicModule = {
      module: class ConfigModule {},
      providers: [
        { provide: 'POOL_CONFIG', useValue: { binding: 'DATABASE' } },
      ],
      exports: ['POOL_CONFIG'],
    };

    const app = await NestFactory.createApplicationContext(
      CloudflareTypeOrmModule.forRootAsync<{ DATABASE: Hyperdrive }>({
        imports: [configModule],
        inject: ['POOL_CONFIG'],
        useFactory: (config: { binding: string }) => ({
          hyperdrive: config.binding as 'DATABASE',
          poolFactory: connectionString => {
            events.push(`create:${connectionString}`);

            return {
              connect(callback) {
                callback(
                  undefined,
                  {
                    async query() {
                      return {
                        command: 'SELECT',
                        rows: [{ value: 99 }],
                        rowCount: 1,
                      };
                    },
                  },
                  () => undefined,
                );
              },
              end() {
                events.push('end');
              },
            };
          },
        }),
      }),
      { abortOnError: false, logger: false },
    );

    const dataSource = app.get(DataSource);
    const scope = app.get(CloudflareTypeOrmScope);

    try {
      const result = await scope.run(
        async () => {
          const runner = dataSource.createQueryRunner();

          try {
            return await runner.query('SELECT 99 AS value');
          } finally {
            await runner.release();
          }
        },
        {
          env: {
            DATABASE: {
              connectionString: 'postgres://hyperdrive.test/db',
            } as Hyperdrive,
          },
        },
      );

      expect(result).toEqual([{ value: 99 }]);
      expect(events).toEqual(['create:postgres://hyperdrive.test/db', 'end']);
    } finally {
      await app.close();
    }
  });

  it('reuses an outer caller-owned test pool on isolated: true when Hyperdrive is absent', async () => {
    let ended = 0;

    const callerPool = {
      connect(callback: Parameters<ConnectionPool['connect']>[0]) {
        callback(
          undefined,
          {
            async query() {
              return { command: 'SELECT', rows: [{ ok: true }], rowCount: 1 };
            },
          },
          () => undefined,
        );
      },
      end() {
        ended++;
      },
    };

    const app = await NestFactory.createApplicationContext(
      CloudflareTypeOrmModule.forRoot<{ DATABASE?: Hyperdrive }>({
        hyperdrive: 'DATABASE',
      }),
      { abortOnError: false, logger: false },
    );

    const dataSource = app.get(DataSource);
    const scope = app.get(CloudflareTypeOrmScope);

    try {
      const rows = await scope.run(
        () =>
          scope.run(
            async () => {
              const runner = dataSource.createQueryRunner();

              try {
                return await runner.query('SELECT true AS ok');
              } finally {
                await runner.release();
              }
            },
            { isolated: true },
          ),
        { connectionPool: callerPool },
      );

      expect(rows).toEqual([{ ok: true }]);
      expect(ended).toBe(0);
    } finally {
      await app.close();
    }
  });
});

describe('SnakeNamingStrategy', () => {
  const strategy = new SnakeNamingStrategy();

  it('converts implicit columns, including embedded prefixes', () => {
    expect(strategy.columnName('firstName', undefined, [])).toBe('first_name');

    expect(
      strategy.columnName('postalCode', undefined, ['shippingAddress', 'home']),
    ).toBe('shipping_address_home_postal_code');
  });

  it('keeps explicit column names and converts join columns', () => {
    expect(strategy.columnName('firstName', 'LegacyName', [])).toBe(
      'LegacyName',
    );

    expect(strategy.joinColumnName('accountOwner', 'userId')).toBe(
      'account_owner_user_id',
    );
  });
});
