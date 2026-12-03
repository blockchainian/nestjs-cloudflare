/** Metadata written by the official Cron decorator, which has no public accessor. */
export const CRON_METADATA = 'SCHEDULE_CRON_OPTIONS';

/** Metadata written by the CloudflareCron decorator. */
export const CLOUDFLARE_CRON_METADATA = Symbol.for(
  'nestjs-cloudflare:cron-metadata',
);

export const CRON_EXPLORER = Symbol.for('nestjs-cloudflare:cron-explorer');

/** Internal token storing resolved `CloudflareScheduleModule` options. */
export const CLOUDFLARE_SCHEDULE_OPTIONS = Symbol.for(
  'nestjs-cloudflare:schedule-options',
);
