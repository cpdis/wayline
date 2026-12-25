/**
 * Shape checks for the whole-object records in a room document (waypointsById, variants,
 * comments, segmentCache). Yjs accepts any JSON value from any editor, so these run twice:
 *  - in the Durable Object, which deletes a record a client wrote in the wrong shape
 *    (worker/room/persistence.ts), so it is never kept or handed to newcomers;
 *  - in the browser, which skips such a record when reading (roomDocController.ts), so a
 *    malformed value that reaches it before the room's repair cannot break rendering.
 * Valid records written by the app pass unchanged; nothing here rewrites a valid record.
 */
import type {
  CommentMessage,
  MapComment,
  RouteVariant,
  SyncedRouteSegment,
  Waypoint,
} from '../src/types/route';

/** Same list as roomDoc.ROUTING_MODES; repeated here so the two modules do not import each other. */
const ROUTING_MODES: readonly string[] = ['trail', 'direct', 'manual'];

export type RecordRoot = 'waypointsById' | 'variants' | 'comments' | 'segmentCache';
export const RECORD_ROOTS: readonly RecordRoot[] = ['waypointsById', 'variants', 'comments', 'segmentCache'];

/** Generous ceilings: far above anything the UI produces, low enough to stop abuse. */
const MAX_SHORT_TEXT = 1_000;
const MAX_COMMENT_TEXT = 20_000;
const MAX_MESSAGES = 500;
const MAX_VARIANT_WAYPOINTS = 500;
const MAX_ENCODED = 400_000;
const MAX_MANEUVERS = 5_000;

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function isNum(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}
function isStr(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length <= max;
}
function isOptStr(value: unknown, max: number): boolean {
  return value === undefined || isStr(value, max);
}
function isOptBool(value: unknown): boolean {
  return value === undefined || typeof value === 'boolean';
}
/** Finite only: the map can report longitudes past ±180 after panning across the antimeridian. */
function isLngLat(value: JsonRecord): boolean {
  return isNum(value.lng) && isNum(value.lat);
}

export function isValidWaypoint(value: unknown): value is Waypoint {
  return (
    isRecord(value) &&
    isStr(value.id, MAX_SHORT_TEXT) &&
    isLngLat(value) &&
    ROUTING_MODES.includes(value.modeFromPrev as string)
  );
}

export function isValidVariant(value: unknown): value is RouteVariant {
  return (
    isRecord(value) &&
    isStr(value.id, MAX_SHORT_TEXT) &&
    isStr(value.name, MAX_SHORT_TEXT) &&
    isStr(value.color, 32) &&
    isOptStr(value.authorId, MAX_SHORT_TEXT) &&
    isOptStr(value.authorName, MAX_SHORT_TEXT) &&
    isNum(value.createdAt) &&
    Array.isArray(value.waypoints) &&
    value.waypoints.length <= MAX_VARIANT_WAYPOINTS &&
    value.waypoints.every(isValidWaypoint) &&
    isOptBool(value.preferLaneways) &&
    isOptBool(value.preferRoads) &&
    isOptBool(value.preferHills)
  );
}

function isValidMessage(value: unknown): value is CommentMessage {
  return (
    isRecord(value) &&
    isStr(value.id, MAX_SHORT_TEXT) &&
    isStr(value.authorId, MAX_SHORT_TEXT) &&
    isStr(value.authorName, MAX_SHORT_TEXT) &&
    isStr(value.authorColor, 32) &&
    isStr(value.text, MAX_COMMENT_TEXT) &&
    isNum(value.createdAt)
  );
}

export function isValidComment(value: unknown): value is MapComment {
  return (
    isRecord(value) &&
    isStr(value.id, MAX_SHORT_TEXT) &&
    isLngLat(value) &&
    typeof value.resolved === 'boolean' &&
    isNum(value.createdAt) &&
    Array.isArray(value.messages) &&
    value.messages.length <= MAX_MESSAGES &&
    value.messages.every(isValidMessage)
  );
}

/**
 * Segments are a cache any editor may refill, read by geometry code that only needs the encoded
 * strings to be strings; numbers default harmlessly. Kept loose so no valid cache entry is lost.
 */
export function isValidSegment(value: unknown): value is SyncedRouteSegment {
  return (
    isRecord(value) &&
    isStr(value.encodedPath, MAX_ENCODED) &&
    isOptStr(value.encodedElevations, MAX_ENCODED) &&
    (value.maneuvers === undefined ||
      (Array.isArray(value.maneuvers) && value.maneuvers.length <= MAX_MANEUVERS && value.maneuvers.every(isRecord)))
  );
}

export function isValidRecord(root: RecordRoot, value: unknown): boolean {
  switch (root) {
    case 'waypointsById':
      return isValidWaypoint(value);
    case 'variants':
      return isValidVariant(value);
    case 'comments':
      return isValidComment(value);
    case 'segmentCache':
      return isValidSegment(value);
  }
}
