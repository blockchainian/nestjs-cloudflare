import 'reflect-metadata';

import {
  type DynamicModule,
  Injectable,
  Module,
  type Provider,
  Scope,
} from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { Test } from '@nestjs/testing';
import {
  createExecutionContext,
  createScheduledController,
  waitOnExecutionContext,
} from 'cloudflare:test';
import { describe, expect, it } from 'vitest';

import { CLOUDFLARE_ENV } from '../../src/constants.js';
import { CRON_METADATA } from '../../src/schedule/constants.js';
import { CronExplorer } from '../../src/schedule/cron.explorer.js';
import {
  CloudflareCron,
  CloudflareScheduleModule,
  type CloudflareScheduleModuleOptions,
  CloudflareSchedulerRegistry,
} from '../../src/schedule/index.js';

interface TestEnv {
  DD_ENV: string;
  CRON_EXPRESSION?: string;
}

async function createApplication(
  providers: Provider[],
  options: CloudflareScheduleModuleOptions<TestEnv> = {},
  envValue?: TestEnv,
) {
  const envModule: DynamicModule | undefined = envValue
    ? {
        module: class EnvModule {},
        global: true,
        providers: [{ provide: CLOUDFLARE_ENV, useValue: envValue }],
        exports: [CLOUDFLARE_ENV],
      }
    : undefined;

  const app = await Test.createTestingModule({
    imports: [
      ...(envModule ? [envModule] : []),
      CloudflareScheduleModule.forRoot<TestEnv>(options),
    ],
    providers,
  }).compile();

  await app.init();

  return app;
}

function dispatch(explorer: CronExplorer, expression: string) {
  const ctx = createExecutionContext();

  const matched = explorer.dispatch(
    createScheduledController({ cron: expression }),
    ctx,
  );

  return { matched, settled: waitOnExecutionContext(ctx) };
}

describe('CronExplorer', () => {
  describe('onModuleInit', () => {
    it('should keep valid jobs when another expression is undefined', async () => {
      @Injectable()
      class Tasks {
        calls = 0;

        @Cron('0 0 * * *')
        run() {
          this.calls++;
        }

        @Cron(undefined as unknown as string)
        invalid() {}
      }
      const app = await createApplication([Tasks]);

      try {
        const result = dispatch(app.get(CronExplorer), '0 0 * * *');

        expect(result.matched).toBe(true);

        await result.settled;

        expect(app.get(Tasks).calls).toBe(1);
      } finally {
        await app.close();
      }
    });

    it('should discover methods on a factory-provided instance', async () => {
      class Tasks {
        calls = 0;

        @Cron('1 * * * *')
        run() {
          this.calls++;
        }
      }

      const app = await createApplication([
        { provide: Tasks, useFactory: () => new Tasks() },
      ]);

      try {
        const result = dispatch(app.get(CronExplorer), '1 * * * *');

        expect(result.matched).toBe(true);

        await result.settled;

        expect(app.get(Tasks).calls).toBe(1);
      } finally {
        await app.close();
      }
    });

    it('should discover methods on a value-provided instance', async () => {
      class Tasks {
        calls = 0;

        @Cron('2 * * * *')
        run() {
          this.calls++;
        }
      }

      const tasks = new Tasks();

      const app = await createApplication([
        { provide: Tasks, useValue: tasks },
      ]);

      try {
        const result = dispatch(app.get(CronExplorer), '2 * * * *');

        expect(result.matched).toBe(true);

        await result.settled;

        expect(tasks.calls).toBe(1);
      } finally {
        await app.close();
      }
    });

    it('should skip empty and six-field expressions without stopping discovery', async () => {
      class Tasks {
        @Cron('')
        empty() {
          throw new Error('Empty expression was dispatched');
        }

        @Cron('0 * * * * *')
        seconds() {
          throw new Error('Six-field expression was dispatched');
        }
      }

      const app = await createApplication([Tasks]);

      try {
        for (const expression of ['', '0 * * * * *']) {
          const result = dispatch(app.get(CronExplorer), expression);

          expect(result.matched).toBe(false);

          await result.settled;
        }
      } finally {
        await app.close();
      }
    });

    it('should skip request and transient providers without preventing startup', async () => {
      @Injectable({ scope: Scope.REQUEST })
      class RequestTasks {
        @Cron('3 * * * *')
        run() {
          throw new Error('Request-scoped job was dispatched');
        }
      }
      @Injectable({ scope: Scope.TRANSIENT })
      class TransientTasks {
        @Cron('3 * * * *')
        run() {
          throw new Error('Transient job was dispatched');
        }
      }
      const app = await createApplication([RequestTasks, TransientTasks]);

      try {
        const result = dispatch(app.get(CronExplorer), '3 * * * *');

        expect(result.matched).toBe(false);

        await result.settled;
      } finally {
        await app.close();
      }
    });

    it('should use the metadata key written by the official Cron decorator', () => {
      class Tasks {
        @Cron('5 * * * *', { name: 'hourly' })
        run() {}
      }

      expect(Reflect.getMetadata(CRON_METADATA, Tasks.prototype.run)).toEqual({
        name: 'hourly',
        cronTime: '5 * * * *',
      });
    });
  });

  describe('dispatch', () => {
    it('should run every matching method and preserve all handler failures', async () => {
      class Tasks {
        completed = 0;

        @Cron('4 * * * *')
        async fails() {
          throw new Error('First failure');
        }

        @Cron('4 * * * *')
        failsAgain() {
          throw new Error('Second failure');
        }

        @Cron('4 * * * *')
        succeeds() {
          this.completed++;
        }
      }

      const app = await createApplication([Tasks]);

      try {
        const result = dispatch(app.get(CronExplorer), '4 * * * *');

        expect(result.matched).toBe(true);

        const failure: unknown = await result.settled.catch(
          (error: unknown) => error,
        );

        expect(failure).toBeInstanceOf(AggregateError);

        expect((failure as AggregateError).errors).toEqual([
          new Error('First failure'),
          new Error('Second failure'),
        ]);

        expect(app.get(Tasks).completed).toBe(1);
      } finally {
        await app.close();
      }
    });

    it('should require exact expression matching and honor disabled jobs', async () => {
      class Tasks {
        @Cron('5 * * * *', { disabled: true })
        disabled() {
          throw new Error('Disabled job was dispatched');
        }

        @Cron('6 * * * *')
        run() {
          throw new Error('Unmatched job was dispatched');
        }
      }

      const app = await createApplication([Tasks]);

      try {
        for (const expression of ['5 * * * *', '6  * * * *', '7 * * * *']) {
          const result = dispatch(app.get(CronExplorer), expression);

          expect(result.matched).toBe(false);

          await result.settled;
        }
      } finally {
        await app.close();
      }
    });

    it('should skip overlapping calls while a waitForCompletion job is running', async () => {
      let release: (() => void) | undefined;

      const completion = new Promise<void>(resolve => {
        release = resolve;
      });

      class Tasks {
        calls = 0;

        @Cron('7 * * * *', { waitForCompletion: true })
        async run() {
          this.calls++;
          await completion;
        }
      }

      const app = await createApplication([Tasks]);

      try {
        const explorer = app.get(CronExplorer);
        const first = dispatch(explorer, '7 * * * *');
        const second = dispatch(explorer, '7 * * * *');

        expect(first.matched).toBe(true);
        expect(second.matched).toBe(true);

        await second.settled;

        expect(app.get(Tasks).calls).toBe(1);

        release?.();
        await first.settled;
        const third = dispatch(explorer, '7 * * * *');

        await third.settled;

        expect(app.get(Tasks).calls).toBe(2);
      } finally {
        release?.();
        await app.close();
      }
    });
  });

  describe('@CloudflareCron and CloudflareSchedulerRegistry', () => {
    it('evaluates @CloudflareCron dynamically against env and supports array/false results', async () => {
      @Injectable()
      class DynamicTasks {
        calls: string[] = [];

        @CloudflareCron<TestEnv>(
          env =>
            env.DD_ENV === 'staging'
              ? ['4 * * * *', '14 * * * *']
              : '4-59/5 * * * *',
          { name: 'relay-feed' },
        )
        runRelay(controller: ScheduledController) {
          this.calls.push(controller.cron);
        }

        @CloudflareCron<TestEnv>(env =>
          env.DD_ENV === 'staging' ? false : '5 * * * *',
        )
        productionOnly(controller: ScheduledController) {
          this.calls.push(`prod:${controller.cron}`);
        }
      }

      const stagingApp = await createApplication(
        [DynamicTasks],
        {},
        {
          DD_ENV: 'staging',
        },
      );

      try {
        const explorer = stagingApp.get(CronExplorer);

        const matchedStaging = dispatch(explorer, '14 * * * *');

        expect(matchedStaging.matched).toBe(true);

        await matchedStaging.settled;

        const skippedProd = dispatch(explorer, '5 * * * *');

        expect(skippedProd.matched).toBe(false);

        await skippedProd.settled;

        expect(stagingApp.get(DynamicTasks).calls).toEqual(['14 * * * *']);
      } finally {
        await stagingApp.close();
      }
    });

    it('throws AggregateError when a dynamic resolver returns a non-empty invalid cron string', async () => {
      @Injectable()
      class InvalidDynamicTasks {
        @CloudflareCron<TestEnv>(() => '0 * * * * *', { name: 'bad-dynamic' })
        bad() {}
      }

      const app = await createApplication(
        [InvalidDynamicTasks],
        {},
        {
          DD_ENV: 'staging',
        },
      );

      try {
        const result = dispatch(app.get(CronExplorer), '0 * * * * *');

        expect(result.matched).toBe(true);

        const error: unknown = await result.settled.catch(
          (cause: unknown) => cause,
        );

        expect(error).toBeInstanceOf(AggregateError);
        expect((error as AggregateError).errors[0]).toBeInstanceOf(Error);

        expect(((error as AggregateError).errors[0] as Error).message).toMatch(
          /five-field cron expression/i,
        );
      } finally {
        await app.close();
      }
    });

    it('supports registry addCronJob, duplicate error, setExpression, enable/disable, and deleteCronJob', async () => {
      const calls: string[] = [];

      const app = await createApplication([]);
      const registry = app.get(CloudflareSchedulerRegistry);
      const explorer = app.get(CronExplorer);

      try {
        const job = registry.addCronJob(
          'dynamic-a',
          '10 * * * *',
          controller => {
            calls.push(`a:${controller.cron}`);
          },
        );

        registry.addCronJob('dynamic-b', '10 * * * *', () => {
          throw new Error('b failed');
        });

        expect(() =>
          registry.addCronJob('dynamic-a', '11 * * * *', () => undefined),
        ).toThrow(/already exists/i);

        expect(registry.doesExist('dynamic-a')).toBe(true);
        expect(registry.getCronJob('dynamic-a')).toBe(job);
        expect(registry.getCronJobs().size).toBe(2);

        const aggregated = dispatch(explorer, '10 * * * *');

        expect(aggregated.matched).toBe(true);

        const failure: unknown = await aggregated.settled.catch(
          (error: unknown) => error,
        );

        expect(failure).toBeInstanceOf(AggregateError);
        expect(calls).toEqual(['a:10 * * * *']);

        job.disable();

        const onlyB = dispatch(explorer, '10 * * * *');

        await onlyB.settled.catch(() => undefined);

        expect(calls).toEqual(['a:10 * * * *']);

        job.enable();
        job.setExpression('12 * * * *');

        const updated = dispatch(explorer, '12 * * * *');

        expect(updated.matched).toBe(true);

        await updated.settled;

        expect(calls).toEqual(['a:10 * * * *', 'a:12 * * * *']);

        registry.deleteCronJob('dynamic-a');

        expect(registry.doesExist('dynamic-a')).toBe(false);
        expect(dispatch(explorer, '12 * * * *').matched).toBe(false);
      } finally {
        await app.close();
      }
    });

    it('supports module-level enabled gate and forRootAsync job overrides', async () => {
      @Injectable()
      class StaticTasks {
        calls: string[] = [];

        @Cron('0 0 * * *', { name: 'digest' })
        run(controller: ScheduledController) {
          this.calls.push(controller.cron);
        }
      }

      @Injectable()
      class CronConfig {
        readonly expression = '30 2 * * *';
      }

      @Module({
        providers: [CronConfig],
        exports: [CronConfig],
      })
      class ConfigModule {}

      const module = await Test.createTestingModule({
        imports: [
          {
            module: class EnvModule {},
            global: true,
            providers: [
              { provide: CLOUDFLARE_ENV, useValue: { DD_ENV: 'production' } },
            ],
            exports: [CLOUDFLARE_ENV],
          },
          CloudflareScheduleModule.forRootAsync<TestEnv>({
            imports: [ConfigModule],
            inject: [CronConfig],
            useFactory: (config: CronConfig) => ({
              enabled: env => env?.DD_ENV !== 'disabled',
              jobs: {
                digest: { expression: config.expression },
              },
            }),
          }),
        ],
        providers: [StaticTasks],
      }).compile();

      await module.init();

      try {
        const explorer = module.get(CronExplorer);

        expect(dispatch(explorer, '0 0 * * *').matched).toBe(false);

        const overridden = dispatch(explorer, '30 2 * * *');

        expect(overridden.matched).toBe(true);

        await overridden.settled;

        expect(module.get(StaticTasks).calls).toEqual(['30 2 * * *']);
      } finally {
        await module.close();
      }
    });
  });
});
