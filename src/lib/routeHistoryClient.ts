/**
 * Browser side of route edit history: reads the room's versions (worker/room/history.ts) and turns
 * a version into map lines for the History preview.
 */
import {
  isRouteVersionSnapshot,
  type RouteVersionInfo,
  type RouteVersionResponse,
  type RouteVersionSnapshot,
} from '../../shared/routeHistory';
import { decodePolyline } from './geo';
import type { LngLat } from './routeDiff';

export interface HistoryListResult {
  versions: RouteVersionInfo[];
  /** Someone is editing right now; their changes become a version once they pause. */
  editing: boolean;
}

function historyUrl(roomId: string, version?: number): string {
  const base = `/api/rooms/${encodeURIComponent(roomId)}/history`;
  return version === undefined ? base : `${base}?version=${version}`;
}

async function readJson(res: Response): Promise<Record<string, unknown>> {
  const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (!res.ok || !body) {
    const message = typeof body?.error === 'string' ? body.error : 'Could not load the route history.';
    throw new Error(message);
  }
  return body;
}

export async function fetchRouteHistory(roomId: string, signal?: AbortSignal): Promise<HistoryListResult> {
  const body = await readJson(await fetch(historyUrl(roomId), { cache: 'no-store', signal }));
  const versions = Array.isArray(body.versions) ? (body.versions as RouteVersionInfo[]) : [];
  return { versions: versions.filter((v) => v && typeof v.id === 'number' && v.summary), editing: body.editing === true };
}

export async function fetchRouteVersion(
  roomId: string,
  id: number,
  signal?: AbortSignal
): Promise<RouteVersionResponse> {
  const body = await readJson(await fetch(historyUrl(roomId, id), { cache: 'no-store', signal }));
  if (!isRouteVersionSnapshot(body.snapshot)) throw new Error('That version could not be read.');
  return { version: body.version as RouteVersionInfo, snapshot: body.snapshot };
}

/** Tells the room a restore of `id` is coming, so it keeps the current route as a version first. */
export async function announceRestore(roomId: string, id: number): Promise<void> {
  await readJson(
    await fetch(historyUrl(roomId), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ restore: id }),
      cache: 'no-store',
    })
  );
}

/** The version's route as map lines: each leg's routed path, or a straight line where it had none. */
export function snapshotLines(snapshot: RouteVersionSnapshot): LngLat[][] {
  const lines: LngLat[][] = [];
  let current: LngLat[] = [];
  for (let i = 0; i < snapshot.waypoints.length - 1; i++) {
    const leg = snapshot.legs[i];
    const a = snapshot.waypoints[i]!;
    const b = snapshot.waypoints[i + 1]!;
    let coords: LngLat[] = [];
    if (leg?.encodedPath) {
      try {
        coords = decodePolyline(leg.encodedPath, 6);
      } catch {
        coords = [];
      }
    }
    if (coords.length < 2) coords = [[a.lng, a.lat], [b.lng, b.lat]];
    if (current.length > 0) {
      const last = current[current.length - 1]!;
      const first = coords[0]!;
      if (last[0] === first[0] && last[1] === first[1]) coords = coords.slice(1);
    }
    current = current.concat(coords);
  }
  if (current.length >= 2) lines.push(current);
  return lines;
}
