import 'reflect-metadata';

import { AsyncLocalStorage } from 'node:async_hooks';

import {
  Controller,
  Get,
  Inject,
  Injectable,
  Module,
  Param,
} from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import {
  InjectEntityManager,
  InjectRepository,
  TypeOrmModule,
} from '@nestjs/typeorm';
import { CloudflareModule, createWorker } from 'nestjs-cloudflare';
import { CloudflareTypeOrmModule } from 'nestjs-cloudflare/typeorm';
import { Pool } from 'pg';
import {
  Entity,
  type EntityManager,
  PrimaryColumn,
  type Repository,
} from 'typeorm';

interface Env {
  DATABASE: Hyperdrive;
}

const scopedConnectionPools = new AsyncLocalStorage<Pool>();
const rollbackError = new Error('Roll back the insert');

@Entity('entries')
class Entry {
  @PrimaryColumn('text')
  id!: string;
}

@Injectable()
class Entries {
  constructor(
    @InjectRepository(Entry) private readonly entries: Repository<Entry>,
    @InjectEntityManager() manager: EntityManager,
  ) {
    if (manager !== entries.manager) {
      throw new Error(
        'The feature repository and EntityManager use different data sources',
      );
    }
  }

  async execute(action: string, id: string) {
    if (action === 'insert') {
      await this.entries.insert({ id });
    }

    if (action === 'commit' || action === 'rollback') {
      try {
        await this.entries.manager.transaction(async manager => {
          const entries = manager.getRepository(Entry);

          await entries.insert({ id });

          if (action === 'rollback') {
            await entries.findOneByOrFail({ id });
            throw rollbackError;
          }
        });
      } catch (error) {
        if (error !== rollbackError) {
          throw error;
        }
      }
    }

    return this.entries.findOneBy({ id });
  }
}

@Module({
  imports: [TypeOrmModule.forFeature([Entry])],
  providers: [Entries],
  exports: [Entries],
})
class EntriesModule {}

@Module({
  imports: [
    CloudflareTypeOrmModule.forRoot({
      autoLoadEntities: true,
      connectionPool: () => {
        const scopedConnectionPool = scopedConnectionPools.getStore();

        if (!scopedConnectionPool) {
          throw new Error('No scoped connection pool is active');
        }

        return scopedConnectionPool;
      },
    }),
    EntriesModule,
  ],
})
class AppModule {}

@Controller('auto')
class AutoEntriesController {
  constructor(@Inject(Entries) private readonly entries: Entries) {}

  @Get('ready')
  ready(): string {
    return 'ready';
  }

  @Get(':action/:id')
  async execute(
    @Param('action') action: string,
    @Param('id') id: string,
  ): Promise<{ entry: Entry | null }> {
    return { entry: await this.entries.execute(action, id) };
  }
}

@Module({
  imports: [
    CloudflareModule.forRoot(),
    CloudflareTypeOrmModule.forRoot<Env>({
      hyperdrive: 'DATABASE',
      autoLoadEntities: true,
    }),
    EntriesModule,
  ],
  controllers: [AutoEntriesController],
})
class AutoAppModule {}

let application: ReturnType<typeof NestFactory.createApplicationContext>;

const autoWorker = createWorker<Env>(() =>
  NestFactory.create(AutoAppModule, { abortOnError: false, logger: false }),
);

export default {
  async fetch(request, env, ctx) {
    const pathname = new URL(request.url).pathname;

    if (pathname.startsWith('/auto/')) {
      return autoWorker.fetch(request, env, ctx);
    }

    application ??= NestFactory.createApplicationContext(AppModule, {
      abortOnError: false,
      logger: false,
    });

    const app = await application;
    const [, action, id] = pathname.split('/');

    if (action === 'ready') {
      return new Response('ready');
    }

    const scopedConnectionPool = new Pool({
      connectionString: env.DATABASE.connectionString,
    });

    let openedConnections = 0;
    let checkedOutConnections = 0;

    scopedConnectionPool.on('connect', () => {
      openedConnections++;
    });

    const data = await scopedConnectionPools.run(
      scopedConnectionPool,
      async () => {
        try {
          return await app.get(Entries).execute(action, id);
        } finally {
          checkedOutConnections =
            scopedConnectionPool.totalCount - scopedConnectionPool.idleCount;

          await scopedConnectionPool.end();
        }
      },
    );

    return Response.json(data, {
      headers: {
        'x-checked-out-connections': String(checkedOutConnections),
        'x-open-connections': String(scopedConnectionPool.totalCount),
        'x-opened-connections': String(openedConnections),
      },
    });
  },
} satisfies ExportedHandler<Env>;
