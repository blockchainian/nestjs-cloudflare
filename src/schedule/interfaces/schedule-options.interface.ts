import type { InjectionToken, ModuleMetadata } from '@nestjs/common';

export type CloudflareCronExpressionResult =
  string | readonly string[] | false | null | undefined;

export type CloudflareCronExpression<Env = Cloudflare.Env> =
  string | ((env: Env) => CloudflareCronExpressionResult);

/** Runtime context passed to dynamic `disabled` predicates on cron jobs. */
export interface CloudflareCronContext<Env = Cloudflare.Env> {
  readonly env: Env;
  readonly controller: ScheduledController;
}

/** Configures a `@CloudflareCron` method or programmatic `addCronJob` registration. */
export interface CloudflareCronOptions<Env = Cloudflare.Env> {
  /** Job name used for registry lookup and `forRootAsync` overrides. */
  name?: string;

  /** Static disabled flag or per-event predicate evaluated against `env` and `controller`. */
  disabled?: boolean | ((context: CloudflareCronContext<Env>) => boolean);

  /** Skips overlapping invocations in the same isolate while an earlier run is active. */
  waitForCompletion?: boolean;
}

/** Overrides a declared cron job's expression or switches in `CloudflareScheduleModule`. */
export interface CloudflareScheduleJobOverride<Env = Cloudflare.Env> {
  expression?: CloudflareCronExpression<Env>;
  disabled?: boolean | ((context: CloudflareCronContext<Env>) => boolean);
  waitForCompletion?: boolean;
}

/** Configures `CloudflareScheduleModule.forRoot()`. */
export interface CloudflareScheduleModuleOptions<Env = Cloudflare.Env> {
  /** Module-level gate evaluated before matching any scheduled handlers. */
  enabled?: boolean | ((env: Env, controller: ScheduledController) => boolean);

  /** Overrides `@Cron` or `@CloudflareCron` metadata keyed by job `name`. */
  jobs?: Readonly<Record<string, CloudflareScheduleJobOverride<Env>>>;
}

/** Configures async registration for `CloudflareScheduleModule.forRootAsync()`. */
export interface CloudflareScheduleModuleAsyncOptions<Env = Cloudflare.Env> {
  imports?: ModuleMetadata['imports'];
  inject?: InjectionToken[];
  useFactory: (
    ...args: never[]
  ) =>
    | Promise<CloudflareScheduleModuleOptions<Env>>
    | CloudflareScheduleModuleOptions<Env>;
}
