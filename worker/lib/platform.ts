import { configureGuardPlatform } from '../../api/_guard';
import type { Env } from '../env';

/**
 * Wires Worker bindings into the shared api/* modules for this isolate: client IP from
 * CF-Connecting-IP and the Workers Rate Limiting bindings declared in wrangler.jsonc. Cheap and
 * idempotent; call at the top of every fetch (bindings are constant per isolate).
 */
export function configureWorkerPlatform(env: Env): void {
  configureGuardPlatform({
    clientIpHeader: 'cf-connecting-ip',
    rateLimiters: {
      20: env.RATE_LIMIT_20,
      30: env.RATE_LIMIT_30,
      60: env.RATE_LIMIT_60,
      90: env.RATE_LIMIT_90,
      120: env.RATE_LIMIT_120,
    },
  });
}
