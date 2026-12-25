/**
 * The Yjs document schema for a Wayline room, shared by the Durable Object and the SPA.
 *
 * Root types (1:1 with the former Liveblocks storage):
 *   meta          Y.Map    title, sport, defaultMode, chaosMode, preferLaneways, preferRoads, routeLocked
 *   waypointOrder Y.Array  ordered waypoint ids of the Main route
 *   waypointsById Y.Map    Waypoint by id (whole-object last-writer-wins)
 *   variants      Y.Map    RouteVariant by id (whole-object last-writer-wins)
 *   comments      Y.Map    MapComment by id (whole-object last-writer-wins)
 *   segmentCache  Y.Map    SyncedRouteSegment by segment key
 */
import * as Y from 'yjs';
import { isValidWaypoint } from './roomRecords';
import type {
  MapComment,
  RouteMeta,
  RouteVariant,
  RoutingMode,
  Sport,
  SyncedRouteSegment,
  Waypoint,
} from '../src/types/route';

/** Must match what LiveblocksRoomShell passes as `initialStorage`. */
export const ROOM_META_DEFAULTS: RouteMeta = {
  title: 'Untitled Course',
  sport: 'run',
  defaultMode: 'trail',
  chaosMode: false,
  preferLaneways: false,
  preferRoads: false,
  routeLocked: false,
};

export const SPORTS: readonly Sport[] = ['run', 'bike'];
export const ROUTING_MODES: readonly RoutingMode[] = ['trail', 'direct', 'manual'];

export interface RoomRoots {
  meta: Y.Map<unknown>;
  waypointOrder: Y.Array<string>;
  waypointsById: Y.Map<Waypoint>;
  variants: Y.Map<RouteVariant>;
  comments: Y.Map<MapComment>;
  segmentCache: Y.Map<SyncedRouteSegment>;
}

/** Plain-JSON form of a room: the same shape Liveblocks returns for `storage?format=json`. */
export interface RoomDocJson extends RouteMeta {
  waypointOrder: string[];
  waypointsById: Record<string, Waypoint>;
  variants: Record<string, RouteVariant>;
  comments: Record<string, MapComment>;
  segmentCache: Record<string, SyncedRouteSegment>;
}

export function getRoomRoots(doc: Y.Doc): RoomRoots {
  return {
    meta: doc.getMap<unknown>('meta'),
    waypointOrder: doc.getArray<string>('waypointOrder'),
    waypointsById: doc.getMap<Waypoint>('waypointsById'),
    variants: doc.getMap<RouteVariant>('variants'),
    comments: doc.getMap<MapComment>('comments'),
    segmentCache: doc.getMap<SyncedRouteSegment>('segmentCache'),
  };
}

/** Writes any missing meta default. Only the server seeds, so two clients can never race on defaults. */
export function seedRoomDefaults(doc: Y.Doc, origin?: unknown): void {
  const { meta } = getRoomRoots(doc);
  doc.transact(() => {
    for (const [key, value] of Object.entries(ROOM_META_DEFAULTS)) {
      if (!meta.has(key)) meta.set(key, value);
    }
  }, origin);
}

export function readRoomMeta(meta: Y.Map<unknown>): RouteMeta {
  const title = meta.get('title');
  const sport = meta.get('sport');
  const defaultMode = meta.get('defaultMode');
  return {
    title: typeof title === 'string' ? title : ROOM_META_DEFAULTS.title,
    sport: SPORTS.includes(sport as Sport) ? (sport as Sport) : ROOM_META_DEFAULTS.sport,
    defaultMode: ROUTING_MODES.includes(defaultMode as RoutingMode)
      ? (defaultMode as RoutingMode)
      : ROOM_META_DEFAULTS.defaultMode,
    chaosMode: Boolean(meta.get('chaosMode')),
    preferLaneways: Boolean(meta.get('preferLaneways')),
    preferRoads: Boolean(meta.get('preferRoads')),
    routeLocked: Boolean(meta.get('routeLocked')),
  };
}

/**
 * Main-route waypoints in order. Skips ids with no record and repeated ids: concurrent
 * delete-and-reinsert reorders (Y.Array has no move) can transiently duplicate an id.
 */
export function readMainWaypoints(roots: Pick<RoomRoots, 'waypointOrder' | 'waypointsById'>): Waypoint[] {
  const out: Waypoint[] = [];
  const seen = new Set<string>();
  for (const id of roots.waypointOrder.toArray()) {
    if (typeof id !== 'string' || seen.has(id)) continue;
    const wp = roots.waypointsById.get(id);
    if (!isValidWaypoint(wp)) continue;
    seen.add(id);
    out.push(wp);
  }
  return out;
}

function mapToRecord<T>(map: Y.Map<T>): Record<string, T> {
  const out: Record<string, T> = {};
  for (const [key, value] of map.entries()) out[key] = value;
  return out;
}

export function roomDocToJson(doc: Y.Doc): RoomDocJson {
  const roots = getRoomRoots(doc);
  return {
    ...readRoomMeta(roots.meta),
    waypointOrder: readMainWaypoints(roots).map((wp) => wp.id),
    waypointsById: mapToRecord(roots.waypointsById),
    variants: mapToRecord(roots.variants),
    comments: mapToRecord(roots.comments),
    segmentCache: mapToRecord(roots.segmentCache),
  };
}

/** Writes a normalised room into a (normally empty) document in one transaction. */
export function applyRoomJson(doc: Y.Doc, json: RoomDocJson, origin?: unknown): void {
  const roots = getRoomRoots(doc);
  doc.transact(() => {
    roots.meta.set('title', json.title);
    roots.meta.set('sport', json.sport);
    roots.meta.set('defaultMode', json.defaultMode);
    roots.meta.set('chaosMode', json.chaosMode);
    roots.meta.set('preferLaneways', json.preferLaneways);
    roots.meta.set('preferRoads', json.preferRoads);
    roots.meta.set('routeLocked', Boolean(json.routeLocked));
    for (const [id, wp] of Object.entries(json.waypointsById)) roots.waypointsById.set(id, wp);
    if (json.waypointOrder.length > 0) roots.waypointOrder.push(json.waypointOrder);
    for (const [id, variant] of Object.entries(json.variants)) roots.variants.set(id, variant);
    for (const [id, comment] of Object.entries(json.comments)) roots.comments.set(id, comment);
    for (const [key, seg] of Object.entries(json.segmentCache)) roots.segmentCache.set(key, seg);
  }, origin);
}
