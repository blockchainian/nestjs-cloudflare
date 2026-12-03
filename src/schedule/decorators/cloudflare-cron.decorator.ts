import { SetMetadata } from '@nestjs/common';

import { CLOUDFLARE_CRON_METADATA } from '../constants.js';
import type {
  CloudflareCronExpression,
  CloudflareCronOptions,
} from '../interfaces/schedule-options.interface.js';

export interface CloudflareCronMetadata<
  Env = unknown,
> extends CloudflareCronOptions<Env> {
  expression: CloudflareCronExpression<Env>;
}

/**
 * Declares a Cloudflare scheduled handler with a static or per-event cron expression.
 *
 * @publicApi
 */
export function CloudflareCron<Env = Cloudflare.Env>(
  expression: CloudflareCronExpression<Env>,
  options: CloudflareCronOptions<Env> = {},
): MethodDecorator {
  return SetMetadata(CLOUDFLARE_CRON_METADATA, {
    ...options,
    expression,
  } satisfies CloudflareCronMetadata<Env>);
}
