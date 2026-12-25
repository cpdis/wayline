import { configureGuardPlatform } from '../../api/_guard';
import { configureFossgisGate } from '../../api/_fossgis';
import type { Env } from '../env';
import { siteFossgisGate } from './fossgisGate';

/**
 * Wires Worker bindings into the shared api/* modules for this isolate: client IP from
 * CF-Connecting-IP, the Workers Rate Limiting bindings declared in wrangler.jsonc and the site-wide
 * turn on the public FOSSGIS router. Cheap and idempotent; call at the top of every fetch (bindings are constant per isolate).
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
  configureFossgisGate(siteFossgisGate(env));
}
