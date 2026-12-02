import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { Test } from '@nestjs/testing';
import {
  createExecutionContext,
  createScheduledController,
} from 'cloudflare:test';
import { env, withEnv } from 'cloudflare:workers';
import { describe, expect, it, vi } from 'vitest';

import {
  CloudflareModule,
  type CloudflareWorker,
  createWorker,
} from '../../src/index.js';
import {
  CloudflareCron,
  CloudflareScheduleModule,
  type CloudflareScheduleModuleOptions,
} from '../../src/schedule/index.js';

interface ScheduleEnv {
  CRON_TARGET?: string;
  ENABLE_CRON_JOBS?: string;
}

function completion() {
  let resolve!: () => void;

  const promise = new Promise<void>(done => {
    resolve = done;
  });

  return { promise, resolve };
}

@Injectable()
class ScheduledTasks {
  started = completion();
  completion = completion();
  completed = false;
  dynamicCalls: string[] = [];

  @Cron('0 0 * * *')
  async run() {
    this.started.resolve();
    await this.completion.promise;
    this.completed = true;
  }

  @Cron('1 0 * * *')
  async fail() {
    throw new Error('Scheduled handler failed');
  }

  @CloudflareCron<ScheduleEnv>(
    eventEnv => eventEnv?.CRON_TARGET ?? '15 * * * *',
    { name: 'env-driven' },
  )
  runDynamic(controller: ScheduledController) {
    this.dynamicCalls.push(controller.cron);
  }
}

async function scheduledWorker(
  scheduleOptions: CloudflareScheduleModuleOptions<ScheduleEnv> = {},
  workerOptions: { fallbackScheduled?: () => void } = {},
): Promise<CloudflareWorker<ScheduleEnv>> {
  return createWorker<ScheduleEnv>(
    async () => {
      const module = await Test.createTestingModule({
        imports: [
          CloudflareModule.forRoot(),
          CloudflareScheduleModule.forRoot<ScheduleEnv>(scheduleOptions),
        ],
        providers: [ScheduledTasks],
      }).compile();

      return module.createNestApplication({ logger: false });
    },
    workerOptions.fallbackScheduled
      ? {
          fallback: {
            scheduled: workerOptions.fallbackScheduled,
          },
        }
      : {},
  );
}

describe('Scheduled worker', () => {
  it('should await matching handlers before resolving scheduled', async () => {
    const worker = await scheduledWorker();
    const app = await worker.getApplication();
    const tasks = app.get(ScheduledTasks);
    let settled = false;

    const invocation = worker
      .scheduled(
        createScheduledController({ cron: '0 0 * * *' }),
        env as ScheduleEnv,
        createExecutionContext(),
      )
      .then(() => {
        settled = true;
      });

    try {
      await tasks.started.promise;

      expect(settled).toBe(false);
      expect(tasks.completed).toBe(false);

      tasks.completion.resolve();
      await invocation;

      expect(settled).toBe(true);
      expect(tasks.completed).toBe(true);
    } finally {
      tasks.completion.resolve();
      await invocation;
      await app.close();
    }
  });

  it('should reject scheduled with matching handler failures', async () => {
    const worker = await scheduledWorker();
    const app = await worker.getApplication();

    try {
      const invocation = worker.scheduled(
        createScheduledController({ cron: '1 0 * * *' }),
        env as ScheduleEnv,
        createExecutionContext(),
      );

      await expect(invocation).rejects.toBeInstanceOf(AggregateError);

      await expect(invocation).rejects.toMatchObject({
        errors: [new Error('Scheduled handler failed')],
      });
    } finally {
      await app.close();
    }
  });

  it('should resolve @CloudflareCron per event env and withEnv()', async () => {
    let worker!: CloudflareWorker<ScheduleEnv>;

    await withEnv({ CRON_TARGET: '20 * * * *' }, async () => {
      worker = await scheduledWorker();

      await worker.getApplication();
    });

    const app = await worker.getApplication();
    const tasks = app.get(ScheduledTasks);

    try {
      await worker.scheduled(
        createScheduledController({ cron: '20 * * * *' }),
        { CRON_TARGET: '20 * * * *' },
        createExecutionContext(),
      );

      await worker.scheduled(
        createScheduledController({ cron: '30 * * * *' }),
        { CRON_TARGET: '30 * * * *' },
        createExecutionContext(),
      );

      expect(tasks.dynamicCalls).toEqual(['20 * * * *', '30 * * * *']);
    } finally {
      await app.close();
    }
  });

  it('should skip disabled module schedules silently without warning or fallback', async () => {
    let fallbackCalls = 0;
    const warnSpy = vi.spyOn(Logger.prototype, 'warn');

    const worker = await scheduledWorker(
      { enabled: eventEnv => eventEnv.ENABLE_CRON_JOBS !== 'false' },
      {
        fallbackScheduled: () => {
          fallbackCalls++;
        },
      },
    );

    const app = await worker.getApplication();
    const tasks = app.get(ScheduledTasks);

    try {
      await worker.scheduled(
        createScheduledController({ cron: '15 * * * *' }),
        { ENABLE_CRON_JOBS: 'false' },
        createExecutionContext(),
      );

      expect(tasks.dynamicCalls).toEqual([]);
      expect(fallbackCalls).toBe(0);
      expect(warnSpy).not.toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
      await app.close();
    }
  });
});
