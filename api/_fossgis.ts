/**
 * The public FOSSGIS Valhalla server, used only when Stadia Maps cannot answer. It is run by
 * volunteers and allows one request a second from a whole site, not per visitor, so every
 * fallback call takes a turn here first.
 *
 * The Worker installs a site-wide gate (worker/lib/fossgisGate.ts). Without one (Vercel, tests,
 * `npm run dev`) the turns are counted per process.
 */

/** A little over the allowed second, so uneven network delay cannot push two calls together. */
const SPACING_MS = 1_100;
/** Longer than this and the caller is refused: better a retry than a long queue. */
const MAX_WAIT_MS = 3_000;

/** Hands out turns `SPACING_MS` apart. */
export class TurnQueue {
  private nextAt = 0;

  /** Milliseconds to wait before calling, or null when the queue is full (no turn is taken). */
  take(now: number): number | null {
    const at = Math.max(now, this.nextAt);
    if (at - now > MAX_WAIT_MS) return null;
    this.nextAt = at + SPACING_MS;
    return at - now;
  }
}

export type FossgisGate = () => Promise<number | null>;

let localQueue = new TurnQueue();
const localGate: FossgisGate = async () => localQueue.take(Date.now());
let gate: FossgisGate = localGate;

/** Installs the site-wide gate for this isolate; null restores the per-process one. */
export function configureFossgisGate(next: FossgisGate | null): void {
  gate = next ?? localGate;
}

/** Forgets the turns taken in this process (used in unit tests). */
export function resetFossgisTurns(): void {
  localQueue = new TurnQueue();
}

/** Waits for a turn. False means FOSSGIS must not be called for this request. */
export async function takeFossgisTurn(): Promise<boolean> {
  let waitMs: number | null;
  try {
    waitMs = await gate();
  } catch {
    // Without the gate the site-wide rate is unknown, so stay off the shared server.
    return false;
  }
  if (waitMs === null) return false;
  if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs));
  return true;
}
