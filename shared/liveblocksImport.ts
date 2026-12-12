/**
 * Pure conversion of a Liveblocks room's Storage into Wayline's Yjs room schema.
 *
 * Accepts both REST output formats of `GET /v2/rooms/{roomId}/storage`:
 *   - `?format=json`: LiveObject/LiveMap → plain object, LiveList → plain array
 *   - default "plain LSON": every Live node is `{ liveblocksType, data }`
 * and tolerates the legacy shapes the Liveblocks adapter tolerated (waypointOrder stored as a
 * plain array, missing variants/segmentCache, optional preferLaneways/preferRoads).
 */
import * as Y from 'yjs';
import type {
  CommentMessage,
  MapComment,
  RouteVariant,
  RoutingMode,
  Sport,
  SyncedRouteSegment,
  Waypoint,
} from '../src/types/route';
import {
  applyRoomJson,
  ROOM_META_DEFAULTS,
  ROUTING_MODES,
  SPORTS,
  type RoomDocJson,
} from './roomDoc';

const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const FALLBACK_COLOR = '#2563EB';
const LIVE_TYPES = new Set(['LiveObject', 'LiveMap', 'LiveList']);

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/** Recursively strips plain-LSON `{ liveblocksType, data }` wrappers. A no-op on `format=json` output. */
export function unwrapPlainLson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(unwrapPlainLson);
  if (!isRecord(value)) return value;
  const tag = value.liveblocksType;
  if (typeof tag === 'string' && LIVE_TYPES.has(tag) && 'data' in value) {
    return unwrapPlainLson(value.data);
  }
  const out: JsonRecord = {};
  for (const [key, child] of Object.entries(value)) out[key] = unwrapPlainLson(child);
  return out;
}

function toRoutingMode(value: unknown, fallback: RoutingMode): RoutingMode {
  return ROUTING_MODES.includes(value as RoutingMode) ? (value as RoutingMode) : fallback;
}

function toWaypoint(value: unknown, id: string): Waypoint | null {
  if (!isRecord(value) || !isFiniteNumber(value.lng) || !isFiniteNumber(value.lat)) return null;
  return {
    id,
    lng: value.lng,
    lat: value.lat,
    modeFromPrev: toRoutingMode(value.modeFromPrev, ROOM_META_DEFAULTS.defaultMode),
  };
}

function toWaypointList(value: unknown): Waypoint[] {
  if (!Array.isArray(value)) return [];
  const out: Waypoint[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (!isRecord(entry) || typeof entry.id !== 'string' || seen.has(entry.id)) continue;
    const wp = toWaypoint(entry, entry.id);
    if (!wp) continue;
    seen.add(wp.id);
    out.push(wp);
  }
  return out;
}

function toVariant(value: unknown, id: string): RouteVariant | null {
  if (!isRecord(value)) return null;
  const variant: RouteVariant = {
    id,
    name: typeof value.name === 'string' && value.name ? value.name : 'Alt',
    color: typeof value.color === 'string' && HEX_COLOR_RE.test(value.color) ? value.color : FALLBACK_COLOR,
    authorId: typeof value.authorId === 'string' ? value.authorId : '',
    authorName: typeof value.authorName === 'string' ? value.authorName : '',
    createdAt: isFiniteNumber(value.createdAt) ? value.createdAt : 0,
    waypoints: toWaypointList(value.waypoints),
  };
  if (typeof value.preferLaneways === 'boolean') variant.preferLaneways = value.preferLaneways;
  if (typeof value.preferRoads === 'boolean') variant.preferRoads = value.preferRoads;
  if (typeof value.preferHills === 'boolean') variant.preferHills = value.preferHills;
  return variant;
}

function toCommentMessage(value: unknown): CommentMessage | null {
  if (!isRecord(value) || typeof value.id !== 'string' || typeof value.text !== 'string') return null;
  return {
    id: value.id,
    authorId: typeof value.authorId === 'string' ? value.authorId : '',
    authorName: typeof value.authorName === 'string' ? value.authorName : '',
    authorColor:
      typeof value.authorColor === 'string' && HEX_COLOR_RE.test(value.authorColor)
        ? value.authorColor
        : FALLBACK_COLOR,
    text: value.text,
    createdAt: isFiniteNumber(value.createdAt) ? value.createdAt : 0,
  };
}

function toComment(value: unknown, id: string): MapComment | null {
  if (!isRecord(value) || !isFiniteNumber(value.lng) || !isFiniteNumber(value.lat)) return null;
  const messages: CommentMessage[] = [];
  if (Array.isArray(value.messages)) {
    for (const raw of value.messages) {
      const message = toCommentMessage(raw);
      if (message) messages.push(message);
    }
  }
  return {
    id,
    lng: value.lng,
    lat: value.lat,
    resolved: Boolean(value.resolved),
    createdAt: isFiniteNumber(value.createdAt) ? value.createdAt : 0,
    messages,
  };
}

function mapRecord<T>(value: unknown, convert: (entry: unknown, key: string) => T | null): Record<string, T> {
  const out: Record<string, T> = {};
  if (!isRecord(value)) return out;
  for (const [key, entry] of Object.entries(value)) {
    const converted = convert(entry, key);
    if (converted) out[key] = converted;
  }
  return out;
}

/**
 * Normalises raw Liveblocks storage into a clean room. Throws only when the payload is not an
 * object at all; every malformed field or entry is defaulted or dropped instead.
 */
export function normalizeLiveblocksStorage(raw: unknown): RoomDocJson {
  const root = unwrapPlainLson(raw);
  if (!isRecord(root)) {
    throw new Error('Liveblocks storage must be a JSON object');
  }

  const allWaypoints = mapRecord(root.waypointsById, toWaypoint);

  // Keep only ordered waypoints (unordered records are unreachable today), first occurrence wins.
  const waypointOrder: string[] = [];
  const waypointsById: Record<string, Waypoint> = {};
  if (Array.isArray(root.waypointOrder)) {
    for (const id of root.waypointOrder) {
      if (typeof id !== 'string' || id in waypointsById) continue;
      const wp = allWaypoints[id];
      if (!wp) continue;
      waypointsById[id] = wp;
      waypointOrder.push(id);
    }
  }

  // The segment cache is imported as-is; only entries the reader would ignore are dropped.
  const segmentCache = mapRecord(root.segmentCache, (entry): SyncedRouteSegment | null =>
    isRecord(entry) && typeof entry.encodedPath === 'string'
      ? (entry as unknown as SyncedRouteSegment)
      : null
  );

  return {
    title: typeof root.title === 'string' ? root.title : ROOM_META_DEFAULTS.title,
    sport: SPORTS.includes(root.sport as Sport) ? (root.sport as Sport) : ROOM_META_DEFAULTS.sport,
    defaultMode: toRoutingMode(root.defaultMode, ROOM_META_DEFAULTS.defaultMode),
    chaosMode: Boolean(root.chaosMode),
    preferLaneways: Boolean(root.preferLaneways),
    preferRoads: Boolean(root.preferRoads),
    routeLocked: Boolean(root.routeLocked),
    waypointOrder,
    waypointsById,
    variants: mapRecord(root.variants, toVariant),
    comments: mapRecord(root.comments, toComment),
    segmentCache,
  };
}

/** Converts raw Liveblocks storage into a fresh Y.Doc. */
export function liveblocksStorageToDoc(raw: unknown): Y.Doc {
  const doc = new Y.Doc();
  applyRoomJson(doc, normalizeLiveblocksStorage(raw));
  return doc;
}
