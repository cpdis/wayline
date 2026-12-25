/**
 * Rules for the room's shared leg cache (segmentCache), shared by the browser adapters and the
 * routing code so both agree on what may be pruned and when a cached leg can be reused.
 *
 * Why this exists: a leg's cache key carries its neighbours' coordinates and the routing
 * preferences. Before these rules, toggling a preference on a route with more legs than the cache
 * cap evicted every original leg, and switching back re-routed the whole route from scratch, so
 * the line (and distance) changed with no point moved.
 */

/** Never prune below this many entries, whatever the route. */
export const MIN_SEGMENT_CACHE_CAP = 120;
/** Room to keep the route's legs under both preference sets (a toggle and back) plus spare. */
const PREF_SETS_KEPT = 2;
const CAP_MARGIN = 40;
const PRUNE_MARGIN = 10;

/**
 * Cap and prune target for a cache whose live route(s) use `activeLegCount` legs. The cap holds
 * every active leg twice over (current and previous preference set), so a toggle and back never
 * evicts the route's own legs.
 */
export function segmentCacheLimits(activeLegCount: number): { cap: number; target: number } {
  const cap = Math.max(MIN_SEGMENT_CACHE_CAP, activeLegCount * PREF_SETS_KEPT + CAP_MARGIN);
  const target = Math.max(MIN_SEGMENT_CACHE_CAP - 35, activeLegCount * PREF_SETS_KEPT + PRUNE_MARGIN);
  return { cap, target };
}

/**
 * A leg key with its neighbour context removed: `v5|prev|A->B|next|mode|sport…` becomes
 * `v5|A->B|mode|sport…`. Two keys with the same signature describe the same leg (same endpoints,
 * mode, sport, preferences and turnaround flag) routed with different neighbours. Keys in any
 * other shape (manual legs, placeholders) are returned unchanged.
 */
export function legSignature(key: string): string {
  const parts = key.split('|');
  if (parts.length >= 6 && parts[0] === 'v5' && (parts[2] ?? '').includes('->')) {
    return [parts[0], parts[2], ...parts.slice(4)].join('|');
  }
  return key;
}

/**
 * Keys to delete so the cache gets back under its cap. Entries whose signature matches an active
 * leg are kept (they are the route's own legs, possibly cached under an older neighbour context);
 * the oldest of the rest go first, in the order given.
 */
export function keysToPrune(allKeys: readonly string[], activeKeys: readonly string[]): string[] {
  const activeSignatures = new Set(activeKeys.map(legSignature));
  const { cap, target } = segmentCacheLimits(activeSignatures.size);
  if (allKeys.length <= cap) return [];
  const out: string[] = [];
  let size = allKeys.length;
  for (const key of allKeys) {
    if (size <= target) break;
    if (activeSignatures.has(legSignature(key))) continue;
    out.push(key);
    size -= 1;
  }
  return out;
}

/**
 * Finds a cached leg with the same signature as `contextKey`, for reuse when the exact key is
 * missing. Keeps a route's geometry stable until one of the leg's own endpoints moves.
 */
export function findBySignature<T>(
  cache: Record<string, T>,
  contextKey: string,
  index?: Map<string, string>
): T | undefined {
  const signature = legSignature(contextKey);
  if (signature === contextKey) return undefined;
  if (index) {
    const key = index.get(signature);
    return key === undefined ? undefined : cache[key];
  }
  for (const key of Object.keys(cache)) {
    if (legSignature(key) === signature) return cache[key];
  }
  return undefined;
}

/** Signature → newest key holding it, for repeated `findBySignature` lookups on one cache. */
export function buildSignatureIndex(keys: Iterable<string>): Map<string, string> {
  const index = new Map<string, string>();
  for (const key of keys) {
    const signature = legSignature(key);
    if (signature !== key) index.set(signature, key);
  }
  return index;
}
