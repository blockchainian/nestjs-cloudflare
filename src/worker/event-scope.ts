import type { INestApplicationContext } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';

import { CLOUDFLARE_EVENT_SCOPES } from '../constants.js';
import {
  CloudflareRequestContext,
  type CloudflareRequestContextValue,
} from './request-context.js';

/**
 * Wraps Nest event execution in an async scope such as a database pool.
 *
 * @publicApi
 */
export interface CloudflareEventScope {
  run<T>(
    context: CloudflareRequestContextValue,
    callback: () => Promise<T> | T,
  ): Promise<T>;
}

/**
 * Runs an event callback inside `CloudflareRequestContext` and all registered event scopes.
 *
 * @publicApi
 */
export function runWithEventScopes<T>(
  app: INestApplicationContext,
  context: CloudflareRequestContextValue,
  callback: () => Promise<T> | T,
): Promise<T> {
  const moduleRef = app.get(ModuleRef);
  let requestContext: CloudflareRequestContext | undefined;

  try {
    // ModuleRef lookups bypass the application's logging exception proxy.
    requestContext = moduleRef.get(CloudflareRequestContext, { strict: false });
  } catch {
    // Request context is optional when CloudflareModule was not imported.
  }

  const scopes = resolveEventScopes(moduleRef);

  const execute = (): Promise<T> => {
    let next = (): Promise<T> => Promise.resolve(callback());

    for (let index = scopes.length - 1; index >= 0; index--) {
      const scope = scopes[index];
      const currentNext = next;

      next = () => scope.run(context, currentNext);
    }

    return next();
  };

  return requestContext ? requestContext.run(context, execute) : execute();
}

function resolveEventScopes(moduleRef: ModuleRef): CloudflareEventScope[] {
  let registered: Array<CloudflareEventScope | readonly CloudflareEventScope[]>;

  try {
    registered = moduleRef.get<
      CloudflareEventScope | readonly CloudflareEventScope[]
    >(CLOUDFLARE_EVENT_SCOPES, { strict: false, each: true });
  } catch {
    return [];
  }

  const scopes: CloudflareEventScope[] = [];
  const seen = new Set<CloudflareEventScope>();

  for (const entry of registered) {
    const items: readonly CloudflareEventScope[] = Array.isArray(entry)
      ? (entry as readonly CloudflareEventScope[])
      : [entry as CloudflareEventScope];

    for (const scope of items) {
      if (scope && typeof scope.run === 'function' && !seen.has(scope)) {
        seen.add(scope);
        scopes.push(scope);
      }
    }
  }

  return scopes;
}
