import type { Waypoint } from '../types/route';

/**
 * Route trimming: keep the section between two points (inclusive) and drop the rest.
 * "Start route here" is keepWaypointRange(list, id, last); "End route here" is (first, id).
 */

/**
 * The points from `fromId` to `toId` inclusive (either order), or null when nothing would change
 * or an id is unknown. Fewer than two kept points is allowed only when the caller asks for it.
 */
export function keepWaypointRange<T extends { id: string }>(
  list: readonly T[],
  fromId: string,
  toId: string
): T[] | null {
  let a = list.findIndex((w) => w.id === fromId);
  let b = list.findIndex((w) => w.id === toId);
  if (a < 0 || b < 0) return null;
  if (a > b) [a, b] = [b, a];
  if (a === 0 && b === list.length - 1) return null;
  return list.slice(a, b + 1);
}

/**
 * One end of a trim: an existing point (its id), or a cut inside the leg that ends at `beforeId`,
 * which becomes a new point at `lng, lat` (on the route line, so the leg re-routes the same way).
 */
export type TrimEnd = string | { beforeId: string; lng: number; lat: number };

/** Position of an end along the list: point i is i, a cut in the leg into point i is i - 0.5. */
function endPosition(list: readonly { id: string }[], end: TrimEnd): number | null {
  const id = typeof end === 'string' ? end : end.beforeId;
  const i = list.findIndex((w) => w.id === id);
  if (i < 0) return null;
  if (typeof end === 'string') return i;
  return i === 0 ? null : i - 0.5;
}

/**
 * Keeps the route between two ends (either order), creating a new point for an end that falls
 * inside a leg. The new end point takes the cut leg's routing mode. Null when nothing would
 * change, an end is unknown, or fewer than two points would remain.
 */
export function keepRouteRange<T extends Waypoint>(
  list: readonly T[],
  from: TrimEnd,
  to: TrimEnd,
  makeId: () => string
): Waypoint[] | null {
  let a = endPosition(list, from);
  let b = endPosition(list, to);
  if (a === null || b === null) return null;
  if (a === b) {
    // Two cuts inside the same leg: keep just that stretch, as two new points.
    if (typeof from === 'string' || typeof to === 'string') return null;
    const into = list[a + 0.5];
    if (!into) return null;
    return [
      { id: makeId(), lng: from.lng, lat: from.lat, modeFromPrev: into.modeFromPrev },
      { id: makeId(), lng: to.lng, lat: to.lat, modeFromPrev: into.modeFromPrev },
    ];
  }
  let [startEnd, endEnd] = [from, to];
  if (a > b) {
    [a, b] = [b, a];
    [startEnd, endEnd] = [to, from];
  }
  if (a === 0 && b === list.length - 1) return null;

  const out: Waypoint[] = [];
  if (Number.isInteger(a)) {
    out.push(...list.slice(a, Math.floor(b) + 1));
  } else if (typeof startEnd !== 'string') {
    const next = list[a + 0.5];
    if (!next) return null;
    out.push({ id: makeId(), lng: startEnd.lng, lat: startEnd.lat, modeFromPrev: next.modeFromPrev });
    out.push(...list.slice(a + 0.5, Math.floor(b) + 1));
  }
  if (!Number.isInteger(b) && typeof endEnd !== 'string') {
    const into = list[b + 0.5];
    if (!into) return null;
    out.push({ id: makeId(), lng: endEnd.lng, lat: endEnd.lat, modeFromPrev: into.modeFromPrev });
  }
  return out.length >= 2 ? out : null;
}
