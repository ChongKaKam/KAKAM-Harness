import type { Context } from 'cordis';
import { SecretVault } from '../../kernel/crypto';
import { createKeyRouter, resolveGatewayDevice } from './keys';
import { recordActivity } from './device-activity';
import { createGatewayPriceRouter } from './gateway-pricing';
import { createProxyRouter } from './proxy';
import { createUpstreamClient } from './upstream';
import { manifest } from './manifest';
export { manifest };

// Origin, Content-Type and JSON size checks run before feature routers. Only
// attribute a failure if the device itself is still authorized.
export function recordBodyRefusal(ctx: Context, authorization: string | undefined, error: unknown) {
  const status = error && typeof error === 'object' && 'status' in error ? error.status : null;
  if (status !== 400 && status !== 403 && status !== 413 && status !== 415) return;
  if (!ctx.kernel.manifests(true).some((f) => f.id === manifest.id && f.enabled)) return;
  try {
    const device = resolveGatewayDevice(ctx, authorization);
    const reasons = {
      400: 'invalid_body',
      403: 'origin_rejected',
      413: 'body_too_large',
      415: 'invalid_content_type',
    };
    recordActivity(ctx.db, device, 'blocked', status, reasons[status]);
  } catch {
    // Never associate invalid credentials with a user or replace the original error.
  }
}

export function createGatewayFeature(secret: string, maxConcurrentRequests?: number) {
  return {
    name: manifest.id,
    inject: ['db', 'http', 'kernel'],
    apply(ctx: Context) {
      const vault = new SecretVault(secret);
      const upstream = createUpstreamClient();
      ctx.effect(() => () => upstream.destroy());
      const admin = createKeyRouter(ctx, vault, upstream);
      const proxy = createProxyRouter(ctx, vault, { maxConcurrentRequests, upstream });
      ctx.effect(() => ctx.http.register(admin));
      ctx.effect(() => ctx.http.register(createGatewayPriceRouter(ctx)));
      ctx.effect(() => ctx.http.register(proxy));
    },
  };
}
