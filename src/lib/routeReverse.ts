import type { Waypoint } from '../types/route';

/**
 * The route run the other way. Each point's `modeFromPrev` describes the leg into it, so the
 * modes move with their legs: the leg into reversed point i is the leg that used to come out of
 * it, i.e. the old leg into the point after it. The first point keeps the old first point's mode
 * (a first point has no leg into it).
 */
export function reverseWaypoints<T extends Waypoint>(list: readonly T[]): T[] {
  const n = list.length;
  if (n < 2) return [...list];
  const out: T[] = [];
  for (let i = 0; i < n; i++) {
    const wp = list[n - 1 - i] as T;
    const mode = i === 0 ? (list[0] as T).modeFromPrev : (list[n - i] as T).modeFromPrev;
    out.push(wp.modeFromPrev === mode ? wp : { ...wp, modeFromPrev: mode });
  }
  return out;
}
