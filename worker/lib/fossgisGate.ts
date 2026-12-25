import type { FossgisGate } from '../../api/_fossgis';

interface GateEnv {
  ROUTE_ROOMS: DurableObjectNamespace;
}

/** `:` is not allowed in room ids, so this object can never be a room (as with `view:<viewId>`). */
const GATE_NAME = 'gate:fossgis';
const GATE_TIMEOUT_MS = 2_000;

/** One Durable Object counts turns for the whole site; rate limit bindings count per location. */
export function siteFossgisGate(env: GateEnv): FossgisGate {
  return async () => {
    const stub = env.ROUTE_ROOMS.get(env.ROUTE_ROOMS.idFromName(GATE_NAME));
    const res = await stub.fetch('https://room.internal/fossgis-turn', {
      method: 'POST',
      signal: AbortSignal.timeout(GATE_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`FOSSGIS gate answered ${res.status}`);
    const { waitMs } = (await res.json()) as { waitMs?: unknown };
    return typeof waitMs === 'number' ? waitMs : null;
  };
}
