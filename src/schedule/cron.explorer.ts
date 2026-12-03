import {
  Inject,
  Injectable,
  Logger,
  type OnModuleInit,
  Optional,
  Scope,
} from '@nestjs/common';
import { DiscoveryService, MetadataScanner, Reflector } from '@nestjs/core';
import type { CronOptions } from '@nestjs/schedule';

import { CLOUDFLARE_ENV } from '../constants.js';
import { CloudflareRequestContext } from '../worker/request-context.js';
import {
  CLOUDFLARE_CRON_METADATA,
  CLOUDFLARE_SCHEDULE_OPTIONS,
  CRON_METADATA,
} from './constants.js';
import type { CloudflareCronMetadata } from './decorators/cloudflare-cron.decorator.js';
import type {
  CloudflareCronContext,
  CloudflareCronExpression,
  CloudflareScheduleModuleOptions,
} from './interfaces/schedule-options.interface.js';
import {
  CloudflareSchedulerRegistry,
  isValidFiveFieldCron,
  type ManagedCronJob,
} from './scheduler.registry.js';

type WorkerExecutionContext = ExecutionContext;

type CronMethod = (
  controller: ScheduledController,
  ctx: WorkerExecutionContext,
) => unknown;

interface DiscoveredCronMetadata {
  expression: CloudflareCronExpression<unknown>;
  name?: string;
  disabled?: boolean | ((context: CloudflareCronContext<unknown>) => boolean);
  waitForCompletion?: boolean;
}

/** Discovers singleton cron methods and dispatches matching scheduled events. */
@Injectable()
export class CronExplorer implements OnModuleInit {
  private readonly logger = new Logger(CronExplorer.name);
  private readonly discoveredJobNames = new Set<string>();

  constructor(
    private readonly discovery: DiscoveryService,
    private readonly scanner: MetadataScanner,
    private readonly reflector: Reflector,
    private readonly registry: CloudflareSchedulerRegistry,
    @Optional()
    @Inject(CLOUDFLARE_SCHEDULE_OPTIONS)
    private readonly moduleOptions?: CloudflareScheduleModuleOptions<unknown>,
    @Optional()
    private readonly requestContext?: CloudflareRequestContext,
    @Optional()
    @Inject(CLOUDFLARE_ENV)
    private readonly fallbackEnv?: unknown,
  ) {}

  /** Collects cron methods from providers and controllers into `CloudflareSchedulerRegistry`. */
  public onModuleInit(): void {
    for (const name of this.discoveredJobNames) {
      this.registry.deleteCronJob(name);
    }

    this.discoveredJobNames.clear();

    for (const provider of [
      ...this.discovery.getProviders(),
      ...this.discovery.getControllers(),
    ]) {
      const instance: object | undefined = provider.instance;

      if (
        !instance ||
        (typeof instance !== 'object' && typeof instance !== 'function')
      ) {
        continue;
      }

      const prototype: object | null = Object.getPrototypeOf(instance);

      if (!prototype) {
        continue;
      }

      for (const methodName of this.scanner.getAllMethodNames(prototype)) {
        const method: unknown = Reflect.get(instance, methodName);

        if (typeof method !== 'function') {
          continue;
        }

        const typedMethod = method as CronMethod;
        const discovered = this.readMetadata(typedMethod);

        if (!discovered) {
          continue;
        }

        if (
          provider.scope === Scope.TRANSIENT ||
          !provider.isDependencyTreeStatic()
        ) {
          this.logger.warn(
            `Cannot register cron job "${provider.name}@${methodName}" because it is defined in a non static provider.`,
          );

          continue;
        }

        const override = discovered.name
          ? this.moduleOptions?.jobs?.[discovered.name]
          : undefined;

        const expression = override?.expression ?? discovered.expression;
        const disabled = override?.disabled ?? discovered.disabled;

        const waitForCompletion =
          override?.waitForCompletion ?? discovered.waitForCompletion;

        if (
          typeof expression !== 'function' &&
          (typeof expression !== 'string' || !isValidFiveFieldCron(expression))
        ) {
          this.logger.warn(
            `Cannot register cron job "${provider.name}@${methodName}" because Workers requires a five-field cron expression.`,
          );

          continue;
        }

        const jobName =
          discovered.name ??
          this.allocateAnonymousName(provider.name, methodName);

        this.registry.addCronJob(
          jobName,
          expression,
          (controller, ctx) => typedMethod.call(instance, controller, ctx),
          { disabled, waitForCompletion },
        );

        this.discoveredJobNames.add(jobName);
      }
    }
  }

  /** Returns whether scheduled execution is enabled at module level for this event. */
  public isEnabled(
    controller: ScheduledController,
    env: unknown = this.resolveEnv(),
  ): boolean {
    const enabled = this.moduleOptions?.enabled;

    if (enabled === undefined) {
      return true;
    }

    if (typeof enabled === 'function') {
      return Boolean(enabled(env, controller));
    }

    return enabled;
  }

  /** Reports matched handler failures through the event execution context. */
  public dispatch(
    controller: ScheduledController,
    ctx: WorkerExecutionContext,
  ): boolean {
    const execution = this.execute(controller, ctx);

    if (!execution) {
      return false;
    }

    ctx.waitUntil(execution);

    return true;
  }

  /** Runs matching handlers and resolves only after all handlers finish. */
  public async dispatchAndWait(
    controller: ScheduledController,
    ctx: WorkerExecutionContext,
  ): Promise<boolean> {
    const execution = this.execute(controller, ctx);

    if (!execution) {
      return false;
    }

    await execution;

    return true;
  }

  private readMetadata(method: CronMethod): DiscoveredCronMetadata | undefined {
    const cloudflareCron = this.reflector.get<
      CloudflareCronMetadata<unknown> | undefined
    >(CLOUDFLARE_CRON_METADATA, method);

    if (cloudflareCron !== undefined) {
      return {
        expression: cloudflareCron.expression,
        name: cloudflareCron.name,
        disabled: cloudflareCron.disabled,
        waitForCompletion: cloudflareCron.waitForCompletion,
      };
    }

    const legacyCron = this.reflector.get<
      (CronOptions & { cronTime: unknown }) | undefined
    >(CRON_METADATA, method);

    if (legacyCron !== undefined) {
      return {
        expression: legacyCron.cronTime as CloudflareCronExpression<unknown>,
        name: legacyCron.name,
        disabled: legacyCron.disabled,
        waitForCompletion: legacyCron.waitForCompletion,
      };
    }

    return undefined;
  }

  private allocateAnonymousName(
    providerName: string,
    methodName: string,
  ): string {
    const base = `${providerName}.${methodName}`;

    if (!this.registry.doesExist(base)) {
      return base;
    }

    let suffix = 2;

    while (this.registry.doesExist(`${base}#${suffix}`)) {
      suffix++;
    }

    return `${base}#${suffix}`;
  }

  private resolveEnv(): unknown {
    return this.requestContext?.tryGet()?.env ?? this.fallbackEnv;
  }

  private execute(
    controller: ScheduledController,
    ctx: WorkerExecutionContext,
  ): Promise<void> | undefined {
    const env = this.resolveEnv();

    if (!this.isEnabled(controller, env)) {
      return undefined;
    }

    const matches: ManagedCronJob<unknown>[] = [];
    const evaluationErrors: unknown[] = [];

    for (const job of this.registry.getManagedJobs()) {
      let isDisabled = false;

      try {
        isDisabled =
          typeof job.disabled === 'function'
            ? Boolean(job.disabled({ env, controller }))
            : Boolean(job.disabled);
      } catch (error) {
        evaluationErrors.push(error);

        continue;
      }

      if (isDisabled) {
        continue;
      }

      if (typeof job.expression === 'string') {
        if (job.expression === controller.cron) {
          matches.push(job);
        }

        continue;
      }

      try {
        const resolved = job.expression(env);

        if (matchesResolvedExpression(resolved, controller.cron, job.name)) {
          matches.push(job);
        }
      } catch (error) {
        evaluationErrors.push(error);
      }
    }

    if (matches.length === 0 && evaluationErrors.length === 0) {
      return undefined;
    }

    return Promise.allSettled(
      matches
        .filter(job => !job.waitForCompletion || !job.running)
        .map(job => {
          job.running = true;

          return Promise.resolve()
            .then(() => job.handler(controller, ctx))
            .finally(() => {
              job.running = false;
            });
        }),
    ).then(results => {
      const errors = [
        ...evaluationErrors,
        ...results
          .filter(result => result.status === 'rejected')
          .map(result => result.reason as unknown),
      ];

      if (errors.length > 0) {
        for (const error of errors) {
          this.logger.error(error);
        }

        throw new AggregateError(errors, 'Cron handlers failed');
      }
    });
  }
}

function matchesResolvedExpression(
  resolved: unknown,
  targetCron: string,
  jobName: string,
): boolean {
  if (
    resolved === false ||
    resolved === null ||
    resolved === undefined ||
    resolved === ''
  ) {
    return false;
  }

  if (typeof resolved === 'string') {
    if (!isValidFiveFieldCron(resolved)) {
      throw new Error(
        `Invalid Cloudflare cron expression "${resolved}" for job "${jobName}": Workers requires a five-field cron expression.`,
      );
    }

    return resolved === targetCron;
  }

  if (Array.isArray(resolved)) {
    let matched = false;

    for (const item of resolved as readonly unknown[]) {
      if (item === '') {
        continue;
      }

      if (typeof item !== 'string' || !isValidFiveFieldCron(item)) {
        throw new Error(
          `Invalid Cloudflare cron expression "${String(item)}" for job "${jobName}": Workers requires a five-field cron expression.`,
        );
      }

      if (item === targetCron) {
        matched = true;
      }
    }

    return matched;
  }

  throw new Error(
    `Invalid Cloudflare cron expression for job "${jobName}": expected a five-field cron string, string array, or false/null/undefined.`,
  );
}
