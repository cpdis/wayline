/**
 * Route edit history: the version snapshot taken by the room (worker/room/history.ts) and read by
 * the History sheet in the browser. Pure, so both sides and the tests share it.
 *
 * A version holds the Main route as a person sees it: its points AND the routed geometry of each
 * leg. Geometry is part of the version because a line can change with no point moved (a leg
 * re-routed against newer map data), and that is exactly what history has to show.
 */
import * as Y from 'yjs';
import { buildLegKey } from '../src/lib/routing';
import type { RoutingMode, Sport, SyncedRouteSegment, Waypoint } from '../src/types/route';
import { getRoomRoots, readMainWaypoints, readRoomMeta } from './roomDoc';
import { findBySignature } from './segmentCachePolicy';

export const ROUTE_VERSION_FORMAT = 1;

export interface RouteVersionSnapshot {
  v: typeof ROUTE_VERSION_FORMAT;
  title: string;
  sport: Sport;
  defaultMode: RoutingMode;
  preferLaneways: boolean;
  preferRoads: boolean;
  waypoints: Waypoint[];
  /** One per leg (waypoints.length - 1); null where the room held no routed geometry for it. */
  legs: (SyncedRouteSegment | null)[];
}

export interface RouteVersionSummary {
  distanceM: number;
  ascentM: number;
  points: number;
  /** Compared with the version before (all zero for the first one). */
  added: number;
  removed: number;
  moved: number;
  /** Legs whose endpoints are unchanged but whose line is different. */
  rerouted: number;
  distanceDeltaM: number;
  titleChanged: boolean;
  prefsChanged: boolean;
}

export interface RouteVersionAuthor {
  /** Account id when signed in, otherwise the browser's anonymous id. */
  userId: string;
  name: string;
  color: string;
  verified: boolean;
}

export type RouteVersionKind = 'auto' | 'baseline' | 'before-restore' | 'restore';

export interface RouteVersionInfo {
  id: number;
  createdAt: number;
  kind: RouteVersionKind;
  authors: RouteVersionAuthor[];
  summary: RouteVersionSummary;
  /** Set on a `restore` version: the version that was restored. */
  restoredFrom?: number | null;
}

export interface RouteHistoryList {
  versions: RouteVersionInfo[];
}

export interface RouteVersionResponse {
  version: RouteVersionInfo;
  snapshot: RouteVersionSnapshot;
}

function haversine(aLng: number, aLat: number, bLng: number, bLat: number): number {
  const r = Math.PI / 180;
  const dLat = (bLat - aLat) * r;
  const dLng = (bLng - aLng) * r;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(aLat * r) * Math.cos(bLat * r) * Math.sin(dLng / 2) ** 2;
  return 2 * 6_371_000 * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** The Main route of a room document, as a version snapshot. */
export function snapshotFromDoc(doc: Y.Doc): RouteVersionSnapshot {
  const roots = getRoomRoots(doc);
  const meta = readRoomMeta(roots.meta);
  const waypoints = readMainWaypoints(roots);
  const prefs = { preferLaneways: meta.preferLaneways, preferRoads: meta.preferRoads };
  const cache: Record<string, SyncedRouteSegment> = {};
  for (const [key, value] of roots.segmentCache.entries()) cache[key] = value;
  const legs: (SyncedRouteSegment | null)[] = [];
  for (let i = 0; i < waypoints.length - 1; i++) {
    const key = buildLegKey(waypoints, i, meta.sport, prefs);
    legs.push(cache[key] ?? findBySignature(cache, key) ?? null);
  }
  return {
    v: ROUTE_VERSION_FORMAT,
    title: meta.title,
    sport: meta.sport,
    defaultMode: meta.defaultMode,
    preferLaneways: meta.preferLaneways,
    preferRoads: meta.preferRoads,
    waypoints: waypoints.map(({ id, lng, lat, modeFromPrev }) => ({ id, lng, lat, modeFromPrev })),
    legs,
  };
}

/**
 * What decides whether two snapshots are the same version: points, line geometry, title and
 * preferences. Elevation profiles and maneuvers ride along with the geometry.
 */
export function snapshotFingerprint(s: RouteVersionSnapshot): string {
  return JSON.stringify([
    s.title,
    s.sport,
    s.preferLaneways,
    s.preferRoads,
    s.waypoints.map((w) => [w.id, w.lng, w.lat, w.modeFromPrev]),
    s.legs.map((leg) => (leg ? leg.encodedPath : null)),
  ]);
}

/** Routed length of a leg, or the straight line where no geometry was cached. */
export function legDistance(s: RouteVersionSnapshot, i: number): number {
  const leg = s.legs[i];
  if (leg) return leg.distanceMeters;
  const a = s.waypoints[i];
  const b = s.waypoints[i + 1];
  return a && b ? haversine(a.lng, a.lat, b.lng, b.lat) : 0;
}

export function snapshotTotals(s: RouteVersionSnapshot): { distanceM: number; ascentM: number } {
  let distanceM = 0;
  let ascentM = 0;
  for (let i = 0; i < s.waypoints.length - 1; i++) {
    distanceM += legDistance(s, i);
    ascentM += s.legs[i]?.ascentMeters ?? 0;
  }
  return { distanceM: Math.round(distanceM), ascentM: Math.round(ascentM) };
}

function samePoint(a: Waypoint, b: Waypoint): boolean {
  return Math.abs(a.lng - b.lng) < 1e-7 && Math.abs(a.lat - b.lat) < 1e-7 && a.modeFromPrev === b.modeFromPrev;
}

export function summarizeVersion(
  current: RouteVersionSnapshot,
  previous: RouteVersionSnapshot | null
): RouteVersionSummary {
  const totals = snapshotTotals(current);
  const base: RouteVersionSummary = {
    ...totals,
    points: current.waypoints.length,
    added: 0,
    removed: 0,
    moved: 0,
    rerouted: 0,
    distanceDeltaM: 0,
    titleChanged: false,
    prefsChanged: false,
  };
  if (!previous) return base;

  const before = new Map(previous.waypoints.map((w) => [w.id, w]));
  const after = new Map(current.waypoints.map((w) => [w.id, w]));
  for (const w of current.waypoints) {
    const old = before.get(w.id);
    if (!old) base.added += 1;
    else if (!samePoint(old, w)) base.moved += 1;
  }
  for (const w of previous.waypoints) if (!after.has(w.id)) base.removed += 1;

  // A leg is re-routed when both endpoints are the same points as before but the line differs.
  const oldLegs = new Map<string, SyncedRouteSegment | null>();
  for (let i = 0; i < previous.waypoints.length - 1; i++) {
    const a = previous.waypoints[i];
    const b = previous.waypoints[i + 1];
    if (a && b) oldLegs.set(`${a.id}>${b.id}`, previous.legs[i] ?? null);
  }
  for (let i = 0; i < current.waypoints.length - 1; i++) {
    const a = current.waypoints[i];
    const b = current.waypoints[i + 1];
    if (!a || !b) continue;
    const key = `${a.id}>${b.id}`;
    if (!oldLegs.has(key)) continue;
    const oldA = before.get(a.id);
    const oldB = before.get(b.id);
    if (!oldA || !oldB || !samePoint(oldA, a) || !samePoint(oldB, b)) continue;
    const oldPath = oldLegs.get(key)?.encodedPath ?? null;
    const newPath = current.legs[i]?.encodedPath ?? null;
    if (oldPath !== null && newPath !== null && oldPath !== newPath) base.rerouted += 1;
  }

  base.distanceDeltaM = totals.distanceM - snapshotTotals(previous).distanceM;
  base.titleChanged = previous.title !== current.title;
  base.prefsChanged =
    previous.preferLaneways !== current.preferLaneways || previous.preferRoads !== current.preferRoads;
  return base;
}

/** Version validation on the client side: the server built it, but the shape is checked anyway. */
export function isRouteVersionSnapshot(value: unknown): value is RouteVersionSnapshot {
  if (!value || typeof value !== 'object') return false;
  const s = value as Partial<RouteVersionSnapshot>;
  return (
    s.v === ROUTE_VERSION_FORMAT &&
    Array.isArray(s.waypoints) &&
    Array.isArray(s.legs) &&
    s.legs.length === Math.max(0, s.waypoints.length - 1)
  );
}
