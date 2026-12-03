import { Injectable } from '@nestjs/common';

import type {
  CloudflareCronContext,
  CloudflareCronExpression,
  CloudflareCronOptions,
} from './interfaces/schedule-options.interface.js';

export type CloudflareScheduledHandler = (
  controller: ScheduledController,
  ctx: ExecutionContext,
) => unknown;

/** Mutable handle for a registered Cloudflare cron job. */
export interface CloudflareCronJob<Env = unknown> {
  readonly name: string;
  readonly running: boolean;
  setExpression(expression: CloudflareCronExpression<Env>): void;
  setDisabled(
    disabled: boolean | ((context: CloudflareCronContext<Env>) => boolean),
  ): void;
  enable(): void;
  disable(): void;
}

export function isValidFiveFieldCron(expression: string): boolean {
  const trimmed = expression.trim();

  return trimmed.length > 0 && trimmed.split(/\s+/).length === 5;
}

/** @internal */
export class ManagedCronJob<Env = unknown> implements CloudflareCronJob<Env> {
  public running = false;
  public expression: CloudflareCronExpression<Env>;
  public disabled: boolean | ((context: CloudflareCronContext<Env>) => boolean);
  public readonly waitForCompletion: boolean;

  constructor(
    public readonly name: string,
    expression: CloudflareCronExpression<Env>,
    public readonly handler: CloudflareScheduledHandler,
    options: Omit<CloudflareCronOptions<Env>, 'name'> = {},
  ) {
    this.expression = assertValidExpression(name, expression);
    this.disabled = options.disabled ?? false;
    this.waitForCompletion = options.waitForCompletion ?? false;
  }

  public setExpression(expression: CloudflareCronExpression<Env>): void {
    this.expression = assertValidExpression(this.name, expression);
  }

  public setDisabled(
    disabled: boolean | ((context: CloudflareCronContext<Env>) => boolean),
  ): void {
    this.disabled = disabled;
  }

  public enable(): void {
    this.disabled = false;
  }

  public disable(): void {
    this.disabled = true;
  }
}

function assertValidExpression<Env>(
  name: string,
  expression: CloudflareCronExpression<Env>,
): CloudflareCronExpression<Env> {
  if (typeof expression === 'string' && !isValidFiveFieldCron(expression)) {
    throw new Error(
      `Cannot register cron job "${name}" because Workers requires a five-field cron expression.`,
    );
  }

  return expression;
}

/**
 * Holds all discovered and programmatically registered Cloudflare cron jobs.
 *
 * @publicApi
 */
@Injectable()
export class CloudflareSchedulerRegistry {
  private readonly jobs = new Map<string, ManagedCronJob<unknown>>();

  /** Registers a new cron job by unique name. Throws if `name` is already registered. */
  public addCronJob<Env = Cloudflare.Env>(
    name: string,
    expression: CloudflareCronExpression<Env>,
    handler: CloudflareScheduledHandler,
    options?: Omit<CloudflareCronOptions<Env>, 'name'>,
  ): CloudflareCronJob<Env> {
    if (this.jobs.has(name)) {
      throw new Error(`Cron job "${name}" already exists`);
    }

    const job = new ManagedCronJob<Env>(name, expression, handler, options);

    this.jobs.set(name, job as ManagedCronJob<unknown>);

    return job;
  }

  /** Returns the registered job for `name`, or `undefined` if not found. */
  public getCronJob(name: string): CloudflareCronJob | undefined {
    return this.jobs.get(name);
  }

  /** Returns a read-only map of all registered cron jobs keyed by name. */
  public getCronJobs(): ReadonlyMap<string, CloudflareCronJob> {
    return this.jobs;
  }

  /** Removes a registered cron job by name. */
  public deleteCronJob(name: string): void {
    this.jobs.delete(name);
  }

  /** Returns whether a cron job with `name` is registered. */
  public doesExist(name: string): boolean {
    return this.jobs.has(name);
  }

  /** @internal */
  public getManagedJobs(): IterableIterator<ManagedCronJob<unknown>> {
    return this.jobs.values();
  }
}
