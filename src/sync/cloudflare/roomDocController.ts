import type { RouteVersionSnapshot } from '../../../shared/routeHistory';
import { keysToPrune } from '../../../shared/segmentCachePolicy';
import * as Y from 'yjs';
import { insertPointsBefore } from '../../lib/insertPoints';
import { keepRouteRange, type TrimEnd } from '../../lib/routeTrim';
import {
  getRoomRoots,
  readMainWaypoints,
  readRoomMeta,
  type RoomRoots,
} from '../../../shared/roomDoc';
import type {
  MapComment,
  RouteMeta,
  RouteSegment,
  RouteVariant,
  RoutingMode,
  Sport,
  SyncedRouteSegment,
  UserProfile,
  Waypoint,
} from '../../types/route';
import { isValidComment, isValidSegment, isValidVariant } from '../../../shared/roomRecords';
import { createId } from '../../lib/config';
import { reverseWaypoints } from '../../lib/routeReverse';
import { deserializeSegment } from '../../lib/routing';
import { MAIN_VARIANT_ID } from '../RoomContext';

/** Keeps one cacheSegments transaction (= one wire frame) far below the server's 1 MB frame cap. */
const SEGMENT_BATCH_CHARS = 200_000;

/** Origin of every user edit: the only origin the undo manager tracks. */
export const LOCAL_ORIGIN = Symbol('wayline-local-edit');
/** Origin of local writes that must never be undoable (default mode, shared segment cache). */
export const BACKGROUND_ORIGIN = Symbol('wayline-background');

export interface RoomDocSnapshot {
  meta: RouteMeta;
  mainWaypoints: Waypoint[];
  variants: RouteVariant[];
  comments: MapComment[];
  sharedSegments: Record<string, RouteSegment>;
}

export interface RoomHistoryState {
  canUndo: boolean;
  canRedo: boolean;
}

const decodedSegmentCache = new Map<string, { raw: SyncedRouteSegment; seg: RouteSegment }>();

function getOrDecodeSegment(key: string, raw: SyncedRouteSegment): RouteSegment {
  const hit = decodedSegmentCache.get(key);
  if (hit && hit.raw === raw) return hit.seg;
  const seg = deserializeSegment(raw);
  if (decodedSegmentCache.size > 400) {
    const oldest = decodedSegmentCache.keys().next().value;
    if (oldest !== undefined) decodedSegmentCache.delete(oldest);
  }
  decodedSegmentCache.set(key, { raw, seg });
  return seg;
}

function shallowArrayEqual<T>(a: T[], b: T[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function metaEqual(a: RouteMeta, b: RouteMeta): boolean {
  return (
    a.title === b.title &&
    a.sport === b.sport &&
    a.defaultMode === b.defaultMode &&
    a.chaosMode === b.chaosMode &&
    a.preferLaneways === b.preferLaneways &&
    a.preferRoads === b.preferRoads &&
    a.routeLocked === b.routeLocked
  );
}

function sortedByCreation<T extends { id: string; createdAt: number }>(
  map: Y.Map<T>,
  isValid: (value: unknown) => value is T
): T[] {
  const arr: T[] = [];
  for (const value of map.values()) {
    // Any editor can write any JSON here; a record in the wrong shape is skipped, not rendered.
    if (isValid(value)) arr.push(value);
  }
  // Map iteration order differs between clients, so ties need a deterministic order.
  arr.sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return arr;
}

/** Ordered Main-route ids without repeats or non-strings. */
function orderedIds(order: Y.Array<string>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const id of order.toArray()) {
    if (typeof id !== 'string' || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

/**
 * Framework-free core of the Cloudflare adapter: reads the Y.Doc into immutable snapshots
 * whose array/object identities only change when their own data changes (what `shallow`
 * did for the Liveblocks adapter), and performs every room mutation with the same semantics
 * as LiveblocksAdapter, action by action.
 */
export class RoomDocController {
  readonly doc: Y.Doc;
  private readonly roots: RoomRoots;
  private readonly undoManager: Y.UndoManager;
  private snapshot: RoomDocSnapshot;
  private history: RoomHistoryState = { canUndo: false, canRedo: false };
  private readonly listeners = new Set<() => void>();
  private readonly historyListeners = new Set<() => void>();

  constructor(doc: Y.Doc) {
    this.doc = doc;
    this.roots = getRoomRoots(doc);
    this.snapshot = {
      meta: readRoomMeta(this.roots.meta),
      mainWaypoints: readMainWaypoints(this.roots),
      variants: sortedByCreation(this.roots.variants, isValidVariant),
      comments: sortedByCreation(this.roots.comments, isValidComment),
      sharedSegments: this.readSharedSegments(),
    };

    // One undo step per action (captureTimeout 0), local user edits only. The segment cache is
    // out of scope altogether, and background writes use an origin that is not tracked.
    this.undoManager = new Y.UndoManager(
      [
        this.roots.meta,
        this.roots.waypointOrder,
        this.roots.waypointsById,
        this.roots.variants,
        this.roots.comments,
      ],
      {
        captureTimeout: 0,
        trackedOrigins: new Set([LOCAL_ORIGIN]),
        // Liveblocks parity: undoing your change to a value restores what you replaced even if a
        // collaborator has since changed that same value. Without this Yjs treats the step as a
        // conflict, skips it, and silently undoes your next-older action instead.
        ignoreRemoteMapChanges: true,
      }
    );
    this.undoManager.on('stack-item-added', this.refreshHistory);
    this.undoManager.on('stack-item-popped', this.refreshHistory);
    this.undoManager.on('stack-cleared', this.refreshHistory);

    doc.on('afterTransaction', this.handleTransaction);
  }

  destroy(): void {
    this.doc.off('afterTransaction', this.handleTransaction);
    this.undoManager.destroy();
    this.listeners.clear();
    this.historyListeners.clear();
  }

  // ---- Reading -------------------------------------------------------------------------------

  getSnapshot = (): RoomDocSnapshot => this.snapshot;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getHistory = (): RoomHistoryState => this.history;

  subscribeHistory = (listener: () => void): (() => void) => {
    this.historyListeners.add(listener);
    return () => {
      this.historyListeners.delete(listener);
    };
  };

  private readSharedSegments(): Record<string, RouteSegment> {
    const out: Record<string, RouteSegment> = {};
    for (const [key, raw] of this.roots.segmentCache.entries()) {
      if (!isValidSegment(raw)) continue;
      out[key] = getOrDecodeSegment(key, raw);
    }
    return out;
  }

  private handleTransaction = (transaction: Y.Transaction): void => {
    const changed = transaction.changedParentTypes;
    if (changed.size === 0) return;
    const { roots } = this;
    const prev = this.snapshot;
    // Root types are compared by identity only, so their element types are irrelevant here.
    const changedRoots = changed as unknown as Map<object, unknown>;
    const touched = (type: object) => changedRoots.has(type);

    let { meta, mainWaypoints, variants, comments, sharedSegments } = prev;

    if (touched(roots.meta)) {
      const next = readRoomMeta(roots.meta);
      if (!metaEqual(prev.meta, next)) meta = next;
    }
    if (touched(roots.waypointOrder) || touched(roots.waypointsById)) {
      const next = readMainWaypoints(roots);
      if (!shallowArrayEqual(prev.mainWaypoints, next)) mainWaypoints = next;
    }
    if (touched(roots.variants)) {
      const next = sortedByCreation(roots.variants, isValidVariant);
      if (!shallowArrayEqual(prev.variants, next)) variants = next;
    }
    if (touched(roots.comments)) {
      const next = sortedByCreation(roots.comments, isValidComment);
      if (!shallowArrayEqual(prev.comments, next)) comments = next;
    }
    if (touched(roots.segmentCache)) {
      sharedSegments = this.readSharedSegments();
    }

    if (
      meta === prev.meta &&
      mainWaypoints === prev.mainWaypoints &&
      variants === prev.variants &&
      comments === prev.comments &&
      sharedSegments === prev.sharedSegments
    ) {
      return;
    }
    this.snapshot = { meta, mainWaypoints, variants, comments, sharedSegments };
    for (const listener of this.listeners) listener();
  };

  private refreshHistory = (): void => {
    const canUndo = this.undoManager.undoStack.length > 0;
    const canRedo = this.undoManager.redoStack.length > 0;
    if (canUndo === this.history.canUndo && canRedo === this.history.canRedo) return;
    this.history = { canUndo, canRedo };
    for (const listener of this.historyListeners) listener();
  };

  // ---- History -------------------------------------------------------------------------------

  undo(): void {
    this.undoManager.undo();
  }

  redo(): void {
    this.undoManager.redo();
  }

  private edit(fn: () => void): void {
    this.doc.transact(fn, LOCAL_ORIGIN);
  }

  private background(fn: () => void): void {
    this.doc.transact(fn, BACKGROUND_ORIGIN);
  }

  private defaultMode(): RoutingMode {
    return readRoomMeta(this.roots.meta).defaultMode;
  }

  // ---- Meta ----------------------------------------------------------------------------------

  setTitle(title: string): void {
    this.edit(() => this.roots.meta.set('title', title));
  }

  setSport(sport: Sport): void {
    this.edit(() => this.roots.meta.set('sport', sport));
  }

  /** Not undoable (was `history.disable` on Liveblocks). */
  setDefaultMode(mode: RoutingMode): void {
    this.background(() => this.roots.meta.set('defaultMode', mode));
  }

  /** Not undoable: undo must never re-lock (or unlock) the route behind someone's back. */
  setRouteLocked(locked: boolean): void {
    this.background(() => this.roots.meta.set('routeLocked', locked));
  }

  setChaosMode(enabled: boolean): void {
    this.edit(() => this.roots.meta.set('chaosMode', enabled));
  }

  setPreferLaneways(enabled: boolean): void {
    this.edit(() => {
      this.roots.meta.set('preferLaneways', enabled);
      if (enabled) this.roots.meta.set('preferRoads', false);
    });
  }

  setPreferRoads(enabled: boolean): void {
    this.edit(() => {
      this.roots.meta.set('preferRoads', enabled);
      if (enabled) this.roots.meta.set('preferLaneways', false);
    });
  }

  // ---- Variants (whole-object last-writer-wins values) ---------------------------------------

  createVariant(variant: RouteVariant): void {
    this.edit(() => {
      this.roots.variants.set(variant.id, variant);
      if (this.roots.meta.get('chaosMode')) this.roots.meta.set('chaosMode', false);
    });
  }

  renameVariant(id: string, name: string): void {
    this.edit(() => {
      const existing = this.roots.variants.get(id);
      if (!existing) return;
      this.roots.variants.set(id, { ...existing, name: name.trim() || existing.name });
    });
  }

  deleteVariant(id: string): void {
    this.edit(() => this.roots.variants.delete(id));
  }

  adoptVariantAsMain(id: string): void {
    this.edit(() => {
      const { variants, waypointOrder, waypointsById, meta } = this.roots;
      const target = variants.get(id);
      if (!target) return;

      for (const oldId of waypointOrder.toArray()) {
        if (typeof oldId === 'string') waypointsById.delete(oldId);
      }
      waypointOrder.delete(0, waypointOrder.length);

      const newIds: string[] = [];
      for (const wp of target.waypoints) {
        const newId = createId('wp');
        waypointsById.set(newId, { id: newId, lng: wp.lng, lat: wp.lat, modeFromPrev: wp.modeFromPrev });
        newIds.push(newId);
      }
      if (newIds.length > 0) waypointOrder.push(newIds);

      if (target.preferLaneways) meta.set('preferLaneways', true);
      variants.delete(id);
    });
  }

  /**
   * Puts the Main route back to a history version (shared/routeHistory.ts) as ONE undoable edit:
   * its points, keeping their ids, and its routing preferences. The version's leg geometry is
   * written to the shared cache first, overwriting what the cache holds under the same keys, so
   * the restored route shows the lines it had then instead of being routed again.
   */
  restoreMainRoute(snapshot: RouteVersionSnapshot): void {
    this.background(() => {
      for (const leg of snapshot.legs) if (leg && isValidSegment(leg)) this.roots.segmentCache.set(leg.key, leg);
    });
    this.edit(() => {
      const { waypointOrder, waypointsById, meta } = this.roots;
      const keep = new Set(snapshot.waypoints.map((w) => w.id));
      for (const oldId of waypointOrder.toArray()) {
        if (typeof oldId === 'string' && !keep.has(oldId)) waypointsById.delete(oldId);
      }
      waypointOrder.delete(0, waypointOrder.length);
      for (const wp of snapshot.waypoints) {
        const current = waypointsById.get(wp.id);
        const next: Waypoint = { id: wp.id, lng: wp.lng, lat: wp.lat, modeFromPrev: wp.modeFromPrev };
        if (
          !current ||
          current.lng !== next.lng ||
          current.lat !== next.lat ||
          current.modeFromPrev !== next.modeFromPrev
        ) {
          waypointsById.set(wp.id, next);
        }
      }
      if (snapshot.waypoints.length > 0) waypointOrder.push(snapshot.waypoints.map((w) => w.id));
      if (meta.get('preferLaneways') !== snapshot.preferLaneways) meta.set('preferLaneways', snapshot.preferLaneways);
      if (meta.get('preferRoads') !== snapshot.preferRoads) meta.set('preferRoads', snapshot.preferRoads);
    });
  }

  private updateVariant(variantId: string, update: (existing: RouteVariant) => RouteVariant | null): void {
    const existing = this.roots.variants.get(variantId);
    if (!existing) return;
    const next = update(existing);
    if (next) this.roots.variants.set(variantId, next);
  }

  // ---- Waypoints -----------------------------------------------------------------------------

  addWaypoint(variantId: string, lng: number, lat: number, mode?: RoutingMode): void {
    this.edit(() => {
      const id = createId('wp');
      const wp: Waypoint = { id, lng, lat, modeFromPrev: mode ?? this.defaultMode() };
      if (variantId === MAIN_VARIANT_ID) {
        this.roots.waypointsById.set(id, wp);
        this.roots.waypointOrder.push([id]);
        return;
      }
      this.updateVariant(variantId, (v) => ({ ...v, waypoints: [...v.waypoints, wp] }));
    });
  }

  /** Appends every point in one transaction, so it is one undo step and one sync update. */
  appendWaypoints(variantId: string, points: readonly { lng: number; lat: number; mode: RoutingMode }[]): void {
    if (points.length === 0) return;
    this.edit(() => {
      const added: Waypoint[] = points.map((p) => ({
        id: createId('wp'),
        lng: p.lng,
        lat: p.lat,
        modeFromPrev: p.mode,
      }));
      if (variantId === MAIN_VARIANT_ID) {
        for (const wp of added) this.roots.waypointsById.set(wp.id, wp);
        this.roots.waypointOrder.push(added.map((wp) => wp.id));
        return;
      }
      this.updateVariant(variantId, (v) => ({ ...v, waypoints: [...v.waypoints, ...added] }));
    });
  }

  insertWaypoints(
    variantId: string,
    beforeId: string,
    points: readonly { lng: number; lat: number; mode: RoutingMode }[],
    nextMode?: RoutingMode
  ): void {
    this.edit(() => {
      const makeId = () => createId('wp');
      if (variantId === MAIN_VARIANT_ID) {
        const { waypointOrder, waypointsById } = this.roots;
        const index = orderedIds(waypointOrder).indexOf(beforeId);
        const before = waypointsById.get(beforeId);
        if (index < 0 || !before) return;
        const next = insertPointsBefore([before], beforeId, points, nextMode, makeId);
        if (!next) return;
        for (const wp of next) if (wp !== before) waypointsById.set(wp.id, wp);
        waypointOrder.insert(index, next.slice(0, -1).map((wp) => wp.id));
        return;
      }
      this.updateVariant(variantId, (v) => {
        const next = insertPointsBefore(v.waypoints, beforeId, points, nextMode, makeId);
        return next ? { ...v, waypoints: next } : null;
      });
    });
  }

  insertWaypointAt(variantId: string, index: number, lng: number, lat: number, mode?: RoutingMode): void {
    this.edit(() => {
      const id = createId('wp');
      const wp: Waypoint = { id, lng, lat, modeFromPrev: mode ?? this.defaultMode() };
      if (variantId === MAIN_VARIANT_ID) {
        const order = this.roots.waypointOrder;
        this.roots.waypointsById.set(id, wp);
        order.insert(Math.max(0, Math.min(order.length, index)), [id]);
        return;
      }
      this.updateVariant(variantId, (v) => {
        const next = [...v.waypoints];
        next.splice(Math.max(0, Math.min(v.waypoints.length, index)), 0, wp);
        return { ...v, waypoints: next };
      });
    });
  }

  moveWaypoint(variantId: string, id: string, lng: number, lat: number): void {
    this.edit(() => {
      if (variantId === MAIN_VARIANT_ID) {
        const existing = this.roots.waypointsById.get(id);
        if (!existing) return;
        this.roots.waypointsById.set(id, { ...existing, lng, lat });
        return;
      }
      this.updateVariant(variantId, (v) => ({
        ...v,
        waypoints: v.waypoints.map((w) => (w.id === id ? { ...w, lng, lat } : w)),
      }));
    });
  }

  removeWaypoint(variantId: string, id: string): void {
    this.edit(() => {
      if (variantId === MAIN_VARIANT_ID) {
        const order = this.roots.waypointOrder;
        this.roots.waypointsById.delete(id);
        for (let i = order.length - 1; i >= 0; i--) {
          if (order.get(i) === id) order.delete(i, 1);
        }
        return;
      }
      this.updateVariant(variantId, (v) => ({ ...v, waypoints: v.waypoints.filter((w) => w.id !== id) }));
    });
  }

  /**
   * Keeps the route between two ends and drops the rest, as one undo step. An end is a point id,
   * or a cut inside a leg that becomes a new point (routeTrim.keepRouteRange).
   */
  keepRouteSection(variantId: string, from: TrimEnd, to: TrimEnd): void {
    this.edit(() => {
      if (variantId === MAIN_VARIANT_ID) {
        const { waypointOrder, waypointsById } = this.roots;
        const ids = orderedIds(waypointOrder);
        const list = ids.map((wpId) => waypointsById.get(wpId)).filter((w): w is Waypoint => Boolean(w));
        if (list.length !== ids.length) return;
        const kept = keepRouteRange(list, from, to, () => createId('wp'));
        if (!kept) return;
        const keep = new Set(kept.map((w) => w.id));
        for (const wpId of ids) if (!keep.has(wpId)) waypointsById.delete(wpId);
        for (const wp of kept) if (!waypointsById.has(wp.id)) waypointsById.set(wp.id, wp);
        waypointOrder.delete(0, waypointOrder.length);
        waypointOrder.push(kept.map((w) => w.id));
        return;
      }
      this.updateVariant(variantId, (v) => {
        const kept = keepRouteRange(v.waypoints, from, to, () => createId('wp'));
        return kept ? { ...v, waypoints: kept } : null;
      });
    });
  }

  setWaypointMode(variantId: string, id: string, mode: RoutingMode): void {
    this.edit(() => {
      if (variantId === MAIN_VARIANT_ID) {
        const existing = this.roots.waypointsById.get(id);
        if (!existing) return;
        this.roots.waypointsById.set(id, { ...existing, modeFromPrev: mode });
        return;
      }
      this.updateVariant(variantId, (v) => ({
        ...v,
        waypoints: v.waypoints.map((w) => (w.id === id ? { ...w, modeFromPrev: mode } : w)),
      }));
    });
  }

  reverseRoute(variantId: string): void {
    this.edit(() => {
      if (variantId === MAIN_VARIANT_ID) {
        // Y.Array has no move: delete and reinsert in one transaction (readers de-duplicate ids).
        const { waypointOrder: order, waypointsById } = this.roots;
        const ids = orderedIds(order);
        if (ids.length < 2) return;
        const list = ids.map((wpId) => waypointsById.get(wpId)).filter((w): w is Waypoint => Boolean(w));
        if (list.length !== ids.length) return;
        // Legs keep their routing mode, so each point's modeFromPrev moves with its leg.
        for (const wp of reverseWaypoints(list)) {
          if (waypointsById.get(wp.id)?.modeFromPrev !== wp.modeFromPrev) waypointsById.set(wp.id, wp);
        }
        order.delete(0, order.length);
        order.push(ids.reverse());
        return;
      }
      this.updateVariant(variantId, (v) =>
        v.waypoints.length < 2 ? null : { ...v, waypoints: reverseWaypoints(v.waypoints) }
      );
    });
  }

  makeOutAndBack(variantId: string): void {
    this.edit(() => {
      if (variantId === MAIN_VARIANT_ID) {
        const { waypointOrder, waypointsById } = this.roots;
        const snapshot = orderedIds(waypointOrder);
        if (snapshot.length < 2) return;
        const added: string[] = [];
        for (let i = snapshot.length - 2; i >= 0; i--) {
          const srcId = snapshot[i];
          const nextId = snapshot[i + 1];
          if (!srcId) continue;
          const src = waypointsById.get(srcId);
          const next = nextId ? waypointsById.get(nextId) : undefined;
          if (!src) continue;
          const newId = createId('wp');
          waypointsById.set(newId, {
            id: newId,
            lng: src.lng,
            lat: src.lat,
            modeFromPrev: next?.modeFromPrev ?? src.modeFromPrev,
          });
          added.push(newId);
        }
        if (added.length > 0) waypointOrder.push(added);
        return;
      }
      this.updateVariant(variantId, (v) => {
        if (v.waypoints.length < 2) return null;
        const tail: Waypoint[] = [];
        for (let i = v.waypoints.length - 2; i >= 0; i--) {
          const src = v.waypoints[i];
          if (!src) continue;
          const next = v.waypoints[i + 1];
          tail.push({
            id: createId('wp'),
            lng: src.lng,
            lat: src.lat,
            modeFromPrev: next?.modeFromPrev ?? src.modeFromPrev,
          });
        }
        return { ...v, waypoints: [...v.waypoints, ...tail] };
      });
    });
  }

  closeLoop(variantId: string): void {
    this.edit(() => {
      if (variantId === MAIN_VARIANT_ID) {
        const { waypointOrder, waypointsById } = this.roots;
        const ids = orderedIds(waypointOrder);
        const firstId = ids[0];
        if (ids.length < 2 || !firstId) return;
        const first = waypointsById.get(firstId);
        if (!first) return;
        const newId = createId('wp');
        waypointsById.set(newId, {
          id: newId,
          lng: first.lng,
          lat: first.lat,
          modeFromPrev: this.defaultMode(),
        });
        waypointOrder.push([newId]);
        return;
      }
      this.updateVariant(variantId, (v) => {
        const first = v.waypoints[0];
        if (v.waypoints.length < 2 || !first) return null;
        return {
          ...v,
          waypoints: [
            ...v.waypoints,
            { id: createId('wp'), lng: first.lng, lat: first.lat, modeFromPrev: this.defaultMode() },
          ],
        };
      });
    });
  }

  clearRoute(variantId: string): void {
    this.edit(() => {
      if (variantId === MAIN_VARIANT_ID) {
        const { waypointOrder, waypointsById } = this.roots;
        for (const id of waypointOrder.toArray()) {
          if (typeof id === 'string') waypointsById.delete(id);
        }
        waypointOrder.delete(0, waypointOrder.length);
        return;
      }
      this.updateVariant(variantId, (v) => ({ ...v, waypoints: [] }));
    });
  }

  // ---- Shared segment cache (never undoable) -------------------------------------------------

  cacheSegments(serialized: SyncedRouteSegment[], activeKeys?: string[]): void {
    if (serialized.length === 0) return;
    const cache = this.roots.segmentCache;

    // Large routes are written as several transactions so no single wire frame gets huge.
    let batch: SyncedRouteSegment[] = [];
    let batchChars = 0;
    const flush = () => {
      if (batch.length === 0) return;
      const pending = batch;
      batch = [];
      batchChars = 0;
      this.background(() => {
        for (const seg of pending) {
          if (!cache.has(seg.key)) cache.set(seg.key, seg);
        }
      });
    };
    for (const seg of serialized) {
      if (cache.has(seg.key)) continue;
      batch.push(seg);
      batchChars += seg.encodedPath.length + seg.encodedElevations.length + 256 * (seg.maneuvers.length + 1);
      if (batchChars >= SEGMENT_BATCH_CHARS) flush();
    }
    flush();

    // Runs after the batches above, so the count includes what they add.
    this.background(() => {
      for (const key of keysToPrune(Array.from(cache.keys()), activeKeys ?? [])) cache.delete(key);
    });
  }

  // ---- Comments ------------------------------------------------------------------------------

  addComment(comment: MapComment): void {
    this.edit(() => this.roots.comments.set(comment.id, comment));
  }

  replyComment(commentId: string, text: string, author: UserProfile): void {
    this.edit(() => {
      const existing = this.roots.comments.get(commentId);
      if (!existing) return;
      this.roots.comments.set(commentId, {
        ...existing,
        messages: [
          ...existing.messages,
          {
            id: createId('msg'),
            authorId: author.userId,
            authorName: author.name,
            authorColor: author.color,
            text,
            createdAt: Date.now(),
          },
        ],
      });
    });
  }

  toggleResolveComment(commentId: string): void {
    this.edit(() => {
      const existing = this.roots.comments.get(commentId);
      if (!existing) return;
      this.roots.comments.set(commentId, { ...existing, resolved: !existing.resolved });
    });
  }

  deleteComment(commentId: string): void {
    this.edit(() => this.roots.comments.delete(commentId));
  }
}
