/**
 * Injection token for the native Cloudflare environment.
 *
 * @publicApi
 */
export const CLOUDFLARE_ENV = Symbol('CLOUDFLARE_ENV');

/**
 * Injection token for event-scoped providers registered by optional modules.
 *
 * @publicApi
 */
export const CLOUDFLARE_EVENT_SCOPES = Symbol.for(
  'nestjs-cloudflare:event-scopes',
);
