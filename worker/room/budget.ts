/**
 * Per-socket message budgets for a room (token buckets). Before these, a socket could send
 * unlimited presence frames (each fanned out to every peer), unlimited SyncStep1 requests (each
 * makes the room encode its whole document, up to 8 MB) and unlimited document updates.
 *
 * Kept in memory per WebSocket: a hibernated room forgets them, which only ever refills a
 * budget, and a room only hibernates when its sockets are quiet anyway.
 */

export interface BucketLimits {
  /** Most tokens the bucket holds (the burst). */
  capacity: number;
  /** Tokens added per second. */
  perSecond: number;
}

export interface Bucket {
  tokens: number;
  at: number;
}

/** Takes `cost` tokens if available. Mutates and returns whether it was allowed. */
export function take(bucket: Bucket, limits: BucketLimits, cost: number, now: number): boolean {
  const elapsed = Math.max(0, now - bucket.at) / 1000;
  bucket.tokens = Math.min(limits.capacity, bucket.tokens + elapsed * limits.perSecond);
  bucket.at = now;
  if (bucket.tokens < cost) return false;
  bucket.tokens -= cost;
  return true;
}

/** Presence (cursors, selection): clients throttle to one per 32 ms; excess frames are dropped. */
export const PRESENCE_LIMITS: BucketLimits = { capacity: 80, perSecond: 40 };
/** Full-state requests: one per connect is normal; excess frames are dropped. */
export const SYNC_REQUEST_LIMITS: BucketLimits = { capacity: 5, perSecond: 0.1 };
/** Document updates by count: a drag sends many small ones. Exceeding closes the socket. */
export const UPDATE_COUNT_LIMITS: BucketLimits = { capacity: 400, perSecond: 100 };
/** Document updates by bytes: an import may send a few MB at once. Exceeding closes the socket. */
export const UPDATE_BYTE_LIMITS: BucketLimits = { capacity: 8 * 1024 * 1024, perSecond: 256 * 1024 };

/** Sockets a single room accepts at once. */
export const MAX_ROOM_SOCKETS = 200;

export interface SocketBudget {
  presence: Bucket;
  syncRequest: Bucket;
  updateCount: Bucket;
  updateBytes: Bucket;
}

export function freshBudget(now: number): SocketBudget {
  const full = (limits: BucketLimits): Bucket => ({ tokens: limits.capacity, at: now });
  return {
    presence: full(PRESENCE_LIMITS),
    syncRequest: full(SYNC_REQUEST_LIMITS),
    updateCount: full(UPDATE_COUNT_LIMITS),
    updateBytes: full(UPDATE_BYTE_LIMITS),
  };
}

/** Both update buckets must have room; neither is charged unless both do. */
export function takeUpdate(budget: SocketBudget, bytes: number, now: number): boolean {
  const count = { ...budget.updateCount };
  const size = { ...budget.updateBytes };
  if (!take(count, UPDATE_COUNT_LIMITS, 1, now) || !take(size, UPDATE_BYTE_LIMITS, bytes, now)) return false;
  budget.updateCount = count;
  budget.updateBytes = size;
  return true;
}
