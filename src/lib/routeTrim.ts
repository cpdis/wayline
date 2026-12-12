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
