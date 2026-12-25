import type { RoutingMode, Waypoint } from '../types/route';

/**
 * Puts new points before the point `beforeId`, optionally giving the leg into that point a new
 * mode (it now starts at the last inserted point). Null when nothing would change or the point is
 * gone. Shared by the three sync adapters' `insertWaypoints`.
 */
export function insertPointsBefore(
  list: readonly Waypoint[],
  beforeId: string,
  points: readonly { lng: number; lat: number; mode: RoutingMode }[],
  nextMode: RoutingMode | undefined,
  makeId: () => string
): Waypoint[] | null {
  const index = list.findIndex((w) => w.id === beforeId);
  const before = list[index];
  if (!before || points.length === 0) return null;
  return [
    ...list.slice(0, index),
    ...points.map((p) => ({ id: makeId(), lng: p.lng, lat: p.lat, modeFromPrev: p.mode })),
    nextMode && nextMode !== before.modeFromPrev ? { ...before, modeFromPrev: nextMode } : before,
    ...list.slice(index + 1),
  ];
}
