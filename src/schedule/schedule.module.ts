import { type DynamicModule, Global, Module } from '@nestjs/common';
import { DiscoveryModule } from '@nestjs/core';

import { CLOUDFLARE_SCHEDULE_OPTIONS, CRON_EXPLORER } from './constants.js';
import { CronExplorer } from './cron.explorer.js';
import type {
  CloudflareScheduleModuleAsyncOptions,
  CloudflareScheduleModuleOptions,
} from './interfaces/schedule-options.interface.js';
import { CloudflareSchedulerRegistry } from './scheduler.registry.js';

/**
 * Discovers Nest cron handlers for Cloudflare scheduled events.
 *
 * @publicApi
 */
@Global()
@Module({})
export class CloudflareScheduleModule {
  /** Registers scheduled event discovery without starting a timer scheduler. */
  public static forRoot<Env = Cloudflare.Env>(
    options: CloudflareScheduleModuleOptions<Env> = {},
  ): DynamicModule {
    return {
      module: CloudflareScheduleModule,
      imports: [DiscoveryModule],
      providers: [
        { provide: CLOUDFLARE_SCHEDULE_OPTIONS, useValue: options },
        CloudflareSchedulerRegistry,
        CronExplorer,
        { provide: CRON_EXPLORER, useExisting: CronExplorer },
      ],
      exports: [CloudflareSchedulerRegistry],
    };
  }

  /** Registers scheduled event discovery with async configuration overrides. */
  public static forRootAsync<Env = Cloudflare.Env>(
    options: CloudflareScheduleModuleAsyncOptions<Env>,
  ): DynamicModule {
    return {
      module: CloudflareScheduleModule,
      imports: [DiscoveryModule, ...(options.imports ?? [])],
      providers: [
        {
          provide: CLOUDFLARE_SCHEDULE_OPTIONS,
          inject: options.inject ?? [],
          useFactory: options.useFactory,
        },
        CloudflareSchedulerRegistry,
        CronExplorer,
        { provide: CRON_EXPLORER, useExisting: CronExplorer },
      ],
      exports: [CloudflareSchedulerRegistry],
    };
  }
}
