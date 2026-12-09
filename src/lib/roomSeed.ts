import type {
  MapComment,
  RouteMeta,
  RouteSegment,
  RouteVariant,
  Waypoint,
} from '../types/route';
import { MAIN_VARIANT_ID, type RoomActionsContextValue } from '../sync/RoomContext';

/**
 * "Duplicate route" without adapter support: snapshot the current room, open a fresh room id,
 * then replay the snapshot into the new (empty) room through ordinary room actions. Works on every
 * transport because it only uses `RoomActionsContextValue`.
 *
 * Known losses versus a true server-side copy (needs an adapter/DO "seed room" action):
 * - variant colour/author become the duplicating user's; `preferRoads` on variants is dropped
 *   (createVariant only takes preferLaneways/preferHills);
 * - comment authors become the duplicating user (original names are kept as a text prefix);
 * - the replay is several undoable steps in the new room, not one.
 */
export interface RoomSeed {
  sourceRoomId: string;
  /** Profile user id of whoever duplicated; their own comments get no name prefix. */
  byUserId: string;
  meta: RouteMeta;
  mainWaypoints: Waypoint[];
  variants: RouteVariant[];
  comments: MapComment[];
  segments: RouteSegment[];
}

const pendingSeeds = new Map<string, RoomSeed>();

export function queueRoomSeed(targetRoomId: string, seed: RoomSeed): void {
  pendingSeeds.set(targetRoomId, seed);
}

export function hasRoomSeed(roomId: string): boolean {
  return pendingSeeds.has(roomId);
}

export function takeRoomSeed(roomId: string): RoomSeed | null {
  const seed = pendingSeeds.get(roomId) ?? null;
  pendingSeeds.delete(roomId);
  return seed;
}

export function copyTitle(title: string): string {
  const base = title.trim() || 'Untitled Course';
  return /\(copy\)$/i.test(base) ? base : `${base} (copy)`;
}

function messageText(seed: RoomSeed, msg: MapComment['messages'][number]): string {
  return msg.authorId === seed.byUserId || !msg.authorName
    ? msg.text
    : `${msg.authorName}: ${msg.text}`;
}

/** Replays a snapshot into an empty room. Segments first, so no leg is re-routed. */
export function applyRoomSeed(seed: RoomSeed, actions: RoomActionsContextValue): void {
  if (seed.segments.length > 0) {
    actions.cacheSegments(
      seed.segments,
      seed.segments.map((s) => s.key)
    );
  }

  actions.setTitle(copyTitle(seed.meta.title));
  actions.setSport(seed.meta.sport);
  actions.setDefaultMode(seed.meta.defaultMode);
  if (seed.meta.preferLaneways) actions.setPreferLaneways(true);
  if (seed.meta.preferRoads) actions.setPreferRoads(true);

  // No bulk "set waypoints" action exists: create a temporary variant holding Main's waypoints
  // and adopt it as Main (two synchronous actions on every adapter).
  if (seed.mainWaypoints.length > 0) {
    const tmpId = actions.createVariant(seed.mainWaypoints, 'Main');
    actions.adoptVariantAsMain(tmpId);
  }

  for (const v of seed.variants) {
    actions.createVariant(v.waypoints, v.name, {
      ...(v.preferLaneways !== undefined ? { preferLaneways: v.preferLaneways } : {}),
      ...(v.preferRoads !== undefined ? { preferRoads: v.preferRoads } : {}),
      ...(v.preferHills !== undefined ? { preferHills: v.preferHills } : {}),
    });
  }

  for (const c of seed.comments) {
    const [first, ...rest] = c.messages;
    if (!first) continue;
    const id = actions.addComment(c.lng, c.lat, messageText(seed, first));
    for (const m of rest) actions.replyComment(id, messageText(seed, m));
    if (c.resolved) actions.toggleResolveComment(id);
  }

  actions.setActiveVariantId(MAIN_VARIANT_ID);
}
