import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { getRoomRoots, roomDocToJson, seedRoomDefaults } from '../../../shared/roomDoc';
import type { RouteVariant, SyncedRouteSegment, UserProfile } from '../../types/route';
import { MAIN_VARIANT_ID } from '../RoomContext';
import { RoomDocController } from './roomDocController';

const MAIN = MAIN_VARIANT_ID;
const PROFILE: UserProfile = { userId: 'usr_1', name: 'Zoë Runner', color: '#16A34A' };

function setup() {
  const doc = new Y.Doc();
  seedRoomDefaults(doc, 'seed');
  const c = new RoomDocController(doc);
  return { doc, c, snap: () => c.getSnapshot() };
}

/** Two controllers whose documents exchange every update, like two browsers in one room. */
function pair() {
  const a = setup();
  const b = { doc: new Y.Doc() } as ReturnType<typeof setup>;
  Y.applyUpdate(b.doc, Y.encodeStateAsUpdate(a.doc), 'remote');
  b.c = new RoomDocController(b.doc);
  b.snap = () => b.c.getSnapshot();
  let connected = true;
  const queue: (() => void)[] = [];
  const relay = (from: Y.Doc, to: Y.Doc) =>
    from.on('update', (update: Uint8Array, origin: unknown) => {
      if (origin === 'remote') return;
      const deliver = () => Y.applyUpdate(to, update, 'remote');
      if (connected) deliver();
      else queue.push(deliver);
    });
  relay(a.doc, b.doc);
  relay(b.doc, a.doc);
  return {
    a,
    b,
    disconnect: () => {
      connected = false;
    },
    reconnect: () => {
      connected = true;
      for (const deliver of queue.splice(0)) deliver();
    },
  };
}

function segment(key: string): SyncedRouteSegment {
  return {
    key,
    fromId: 'a',
    toId: 'b',
    mode: 'trail',
    sport: 'run',
    encodedPath: '_p~iF~ps|U_ulLnnqC',
    encodedElevations: '',
    distanceMeters: 1,
    ascentMeters: 0,
    descentMeters: 0,
    durationSeconds: 1,
    provider: 'manual',
    maneuvers: [],
  };
}

function variant(id: string, createdAt: number, extra: Partial<RouteVariant> = {}): RouteVariant {
  return {
    id,
    name: id,
    color: '#2563EB',
    authorId: 'usr_1',
    authorName: 'Zoë',
    createdAt,
    waypoints: [
      { id: `${id}_1`, lng: 1, lat: 1, modeFromPrev: 'trail' },
      { id: `${id}_2`, lng: 2, lat: 2, modeFromPrev: 'direct' },
      { id: `${id}_3`, lng: 3, lat: 3, modeFromPrev: 'manual' },
    ],
    ...extra,
  };
}

const coords = (wps: { lng: number; lat: number }[]) => wps.map((w) => `${w.lng},${w.lat}`).join(' ');

describe('snapshot identity (the Liveblocks `shallow` contract)', () => {
  it('a segmentCache write changes only sharedSegments', () => {
    const { c, snap } = setup();
    c.addWaypoint(MAIN, 1, 1);
    c.createVariant(variant('var_a', 1));
    c.addComment({ id: 'cmt_1', lng: 0, lat: 0, resolved: false, createdAt: 1, messages: [] });
    const before = snap();

    let notified = 0;
    c.subscribe(() => notified++);
    c.cacheSegments([segment('k1')]);
    const after = snap();

    expect(notified).toBe(1);
    expect(after).not.toBe(before);
    expect(after.sharedSegments).not.toBe(before.sharedSegments);
    expect(Object.keys(after.sharedSegments)).toEqual(['k1']);
    expect(after.mainWaypoints).toBe(before.mainWaypoints);
    expect(after.variants).toBe(before.variants);
    expect(after.comments).toBe(before.comments);
    expect(after.meta).toBe(before.meta);
  });

  it('a waypoint move keeps unrelated identities and untouched waypoint objects', () => {
    const { c, snap } = setup();
    c.addWaypoint(MAIN, 1, 1);
    c.addWaypoint(MAIN, 2, 2);
    c.createVariant(variant('var_a', 1));
    const before = snap();
    c.moveWaypoint(MAIN, before.mainWaypoints[0]!.id, 9, 9);
    const after = snap();
    expect(after.mainWaypoints).not.toBe(before.mainWaypoints);
    expect(after.mainWaypoints[1]).toBe(before.mainWaypoints[1]);
    expect(after.variants).toBe(before.variants);
    expect(after.sharedSegments).toBe(before.sharedSegments);
    expect(after.meta).toBe(before.meta);
  });

  it('does not notify for a transaction that changes nothing visible', () => {
    const { c, snap } = setup();
    const before = snap();
    let notified = 0;
    c.subscribe(() => notified++);
    c.setTitle('Untitled Course');
    c.renameVariant('missing', 'x');
    c.removeWaypoint(MAIN, 'missing');
    expect(notified).toBe(0);
    expect(snap()).toBe(before);
  });

  it('decoded segments keep their identity across unrelated cache writes', () => {
    const { c, snap } = setup();
    c.cacheSegments([segment('k1')]);
    const first = snap().sharedSegments.k1;
    c.cacheSegments([segment('k2')]);
    expect(snap().sharedSegments.k1).toBe(first);
    expect(first?.coords.length).toBeGreaterThan(0);
  });
});

describe('meta actions', () => {
  it('sets title, sport, default mode and chaos mode', () => {
    const { c, snap } = setup();
    c.setTitle('Bold Park');
    c.setSport('bike');
    c.setDefaultMode('direct');
    c.setChaosMode(true);
    expect(snap().meta).toEqual({
      title: 'Bold Park',
      sport: 'bike',
      defaultMode: 'direct',
      chaosMode: true,
      preferLaneways: false,
      preferRoads: false,
      routeLocked: false,
    });
  });

  it('route lock syncs in meta and is not undoable', () => {
    const { c, snap } = setup();
    c.addWaypoint(MAIN, 115.8, -31.9);
    c.setRouteLocked(true);
    expect(snap().meta.routeLocked).toBe(true);
    c.undo();
    // Undo took back the waypoint, not the lock.
    expect(snap().meta.routeLocked).toBe(true);
    expect(snap().mainWaypoints).toHaveLength(0);
    c.setRouteLocked(false);
    expect(snap().meta.routeLocked).toBe(false);
  });

  it('laneways and roads are mutually exclusive when enabled', () => {
    const { c, snap } = setup();
    c.setPreferLaneways(true);
    expect(snap().meta).toMatchObject({ preferLaneways: true, preferRoads: false });
    c.setPreferRoads(true);
    expect(snap().meta).toMatchObject({ preferLaneways: false, preferRoads: true });
    c.setPreferRoads(false);
    expect(snap().meta).toMatchObject({ preferLaneways: false, preferRoads: false });
  });
});

describe('main-route waypoint actions', () => {
  it('keepRouteSection drops the points outside the range as one undo step', () => {
    const { c, snap } = setup();
    for (let i = 0; i < 5; i++) c.addWaypoint(MAIN, i, i);
    const ids = snap().mainWaypoints.map((w) => w.id);
    c.keepRouteSection(MAIN, ids[2]!, ids[4]!);
    expect(snap().mainWaypoints.map((w) => w.id)).toEqual(ids.slice(2));
    c.undo();
    expect(snap().mainWaypoints.map((w) => w.id)).toEqual(ids);
    c.keepRouteSection(MAIN, ids[0]!, ids[1]!);
    expect(snap().mainWaypoints.map((w) => w.id)).toEqual(ids.slice(0, 2));
  });

  it('adds with the room default mode unless one is given', () => {
    const { c, snap } = setup();
    c.addWaypoint(MAIN, 1, 1);
    c.setDefaultMode('direct');
    c.addWaypoint(MAIN, 2, 2);
    c.addWaypoint(MAIN, 3, 3, 'manual');
    expect(snap().mainWaypoints.map((w) => w.modeFromPrev)).toEqual(['trail', 'direct', 'manual']);
    expect(coords(snap().mainWaypoints)).toBe('1,1 2,2 3,3');
    expect(new Set(snap().mainWaypoints.map((w) => w.id)).size).toBe(3);
  });

  it('inserts at a clamped index', () => {
    const { c, snap } = setup();
    c.addWaypoint(MAIN, 1, 1);
    c.addWaypoint(MAIN, 3, 3);
    c.insertWaypointAt(MAIN, 1, 2, 2);
    c.insertWaypointAt(MAIN, -5, 0, 0);
    c.insertWaypointAt(MAIN, 99, 4, 4);
    expect(coords(snap().mainWaypoints)).toBe('0,0 1,1 2,2 3,3 4,4');
  });

  it('moves, re-modes and removes by id; unknown ids are ignored', () => {
    const { c, snap } = setup();
    c.addWaypoint(MAIN, 1, 1);
    c.addWaypoint(MAIN, 2, 2);
    const [first, second] = snap().mainWaypoints;
    c.moveWaypoint(MAIN, first!.id, 7, 8);
    c.setWaypointMode(MAIN, second!.id, 'manual');
    c.moveWaypoint(MAIN, 'nope', 0, 0);
    expect(snap().mainWaypoints).toEqual([
      { id: first!.id, lng: 7, lat: 8, modeFromPrev: 'trail' },
      { id: second!.id, lng: 2, lat: 2, modeFromPrev: 'manual' },
    ]);
    c.removeWaypoint(MAIN, first!.id);
    expect(snap().mainWaypoints.map((w) => w.id)).toEqual([second!.id]);
    expect(getRoomRoots(c.doc).waypointsById.has(first!.id)).toBe(false);
  });

  it('reverses in place, keeping ids', () => {
    const { c, snap } = setup();
    for (const n of [1, 2, 3, 4]) c.addWaypoint(MAIN, n, n);
    const ids = snap().mainWaypoints.map((w) => w.id);
    c.reverseRoute(MAIN);
    expect(snap().mainWaypoints.map((w) => w.id)).toEqual([...ids].reverse());
    expect(getRoomRoots(c.doc).waypointOrder.length).toBe(4);
  });

  it('out-and-back mirrors the route with each return leg using the outbound leg mode', () => {
    const { c, snap } = setup();
    c.addWaypoint(MAIN, 1, 1, 'trail');
    c.addWaypoint(MAIN, 2, 2, 'direct');
    c.addWaypoint(MAIN, 3, 3, 'manual');
    c.makeOutAndBack(MAIN);
    expect(coords(snap().mainWaypoints)).toBe('1,1 2,2 3,3 2,2 1,1');
    expect(snap().mainWaypoints.map((w) => w.modeFromPrev)).toEqual([
      'trail',
      'direct',
      'manual',
      'manual',
      'direct',
    ]);
  });

  it('closes the loop back to the start with the default mode; needs two points', () => {
    const { c, snap } = setup();
    c.addWaypoint(MAIN, 1, 1);
    c.closeLoop(MAIN);
    c.reverseRoute(MAIN);
    c.makeOutAndBack(MAIN);
    expect(snap().mainWaypoints).toHaveLength(1);
    c.addWaypoint(MAIN, 2, 2);
    c.setDefaultMode('direct');
    c.closeLoop(MAIN);
    expect(coords(snap().mainWaypoints)).toBe('1,1 2,2 1,1');
    expect(snap().mainWaypoints[2]!.modeFromPrev).toBe('direct');
    expect(snap().mainWaypoints[2]!.id).not.toBe(snap().mainWaypoints[0]!.id);
  });

  it('appends a batch in order with each point\'s own mode; an empty batch changes nothing', () => {
    const { c, snap } = setup();
    c.addWaypoint(MAIN, 1, 1);
    const before = snap();
    c.appendWaypoints(MAIN, []);
    expect(snap()).toBe(before);
    c.appendWaypoints(MAIN, [
      { lng: 2, lat: 2, mode: 'trail' },
      { lng: 3, lat: 3, mode: 'manual' },
      { lng: 4, lat: 4, mode: 'manual' },
    ]);
    expect(coords(snap().mainWaypoints)).toBe('1,1 2,2 3,3 4,4');
    expect(snap().mainWaypoints.map((w) => w.modeFromPrev)).toEqual(['trail', 'trail', 'manual', 'manual']);
    expect(new Set(snap().mainWaypoints.map((w) => w.id)).size).toBe(4);
    expect(getRoomRoots(c.doc).waypointsById.size).toBe(4);
  });

  it('clears the route and its records', () => {
    const { c, snap } = setup();
    c.addWaypoint(MAIN, 1, 1);
    c.addWaypoint(MAIN, 2, 2);
    c.clearRoute(MAIN);
    expect(snap().mainWaypoints).toEqual([]);
    expect(getRoomRoots(c.doc).waypointsById.size).toBe(0);
  });
});

describe('variant actions (whole-object values)', () => {
  it('creating a variant turns chaos mode off and sorts by creation time', () => {
    const { c, snap } = setup();
    c.setChaosMode(true);
    c.createVariant(variant('var_b', 20));
    c.createVariant(variant('var_a', 10));
    expect(snap().meta.chaosMode).toBe(false);
    expect(snap().variants.map((v) => v.id)).toEqual(['var_a', 'var_b']);
  });

  it('renames (blank keeps the old name) and deletes', () => {
    const { c, snap } = setup();
    c.createVariant(variant('var_a', 1));
    c.renameVariant('var_a', '  Hills  ');
    expect(snap().variants[0]!.name).toBe('Hills');
    c.renameVariant('var_a', '   ');
    expect(snap().variants[0]!.name).toBe('Hills');
    c.deleteVariant('var_a');
    expect(snap().variants).toEqual([]);
  });

  it('edits waypoints inside the variant object, leaving Main alone', () => {
    const { c, snap } = setup();
    c.addWaypoint(MAIN, 50, 50);
    c.createVariant(variant('var_a', 1));
    const mainBefore = snap().mainWaypoints;

    c.addWaypoint('var_a', 4, 4);
    c.insertWaypointAt('var_a', 1, 1.5, 1.5);
    c.moveWaypoint('var_a', 'var_a_1', 0, 0);
    c.setWaypointMode('var_a', 'var_a_2', 'trail');
    c.removeWaypoint('var_a', 'var_a_3');
    expect(coords(snap().variants[0]!.waypoints)).toBe('0,0 1.5,1.5 2,2 4,4');
    expect(snap().variants[0]!.waypoints[2]!.modeFromPrev).toBe('trail');

    c.reverseRoute('var_a');
    expect(coords(snap().variants[0]!.waypoints)).toBe('4,4 2,2 1.5,1.5 0,0');
    c.closeLoop('var_a');
    expect(coords(snap().variants[0]!.waypoints)).toBe('4,4 2,2 1.5,1.5 0,0 4,4');
    c.clearRoute('var_a');
    expect(snap().variants[0]!.waypoints).toEqual([]);
    expect(snap().mainWaypoints).toBe(mainBefore);

    // Actions on a variant that no longer exists are no-ops.
    c.addWaypoint('var_gone', 1, 1);
    expect(snap().variants).toHaveLength(1);
  });

  it('out-and-back on a variant', () => {
    const { c, snap } = setup();
    c.createVariant(variant('var_a', 1));
    c.makeOutAndBack('var_a');
    expect(coords(snap().variants[0]!.waypoints)).toBe('1,1 2,2 3,3 2,2 1,1');
    expect(snap().variants[0]!.waypoints.map((w) => w.modeFromPrev)).toEqual([
      'trail',
      'direct',
      'manual',
      'manual',
      'direct',
    ]);
  });

  it('adopting a variant replaces Main with fresh ids, carries laneways, and removes the variant', () => {
    const { c, snap } = setup();
    c.addWaypoint(MAIN, 50, 50);
    const oldId = snap().mainWaypoints[0]!.id;
    c.createVariant(variant('var_a', 1, { preferLaneways: true }));
    c.adoptVariantAsMain('var_a');
    expect(coords(snap().mainWaypoints)).toBe('1,1 2,2 3,3');
    expect(snap().mainWaypoints.map((w) => w.modeFromPrev)).toEqual(['trail', 'direct', 'manual']);
    expect(snap().mainWaypoints.some((w) => w.id.startsWith('var_a'))).toBe(false);
    expect(getRoomRoots(c.doc).waypointsById.has(oldId)).toBe(false);
    expect(snap().variants).toEqual([]);
    expect(snap().meta.preferLaneways).toBe(true);
  });
});

describe('comments', () => {
  it('adds, replies, toggles and deletes', () => {
    const { c, snap } = setup();
    c.addComment({ id: 'cmt_2', lng: 1, lat: 1, resolved: false, createdAt: 20, messages: [] });
    c.addComment({ id: 'cmt_1', lng: 1, lat: 1, resolved: false, createdAt: 10, messages: [] });
    expect(snap().comments.map((x) => x.id)).toEqual(['cmt_1', 'cmt_2']);
    c.replyComment('cmt_1', 'Nice hill', PROFILE);
    c.replyComment('missing', 'x', PROFILE);
    expect(snap().comments[0]!.messages).toMatchObject([
      { authorId: 'usr_1', authorName: 'Zoë Runner', authorColor: '#16A34A', text: 'Nice hill' },
    ]);
    c.toggleResolveComment('cmt_1');
    expect(snap().comments[0]!.resolved).toBe(true);
    c.toggleResolveComment('cmt_1');
    expect(snap().comments[0]!.resolved).toBe(false);
    c.deleteComment('cmt_1');
    expect(snap().comments.map((x) => x.id)).toEqual(['cmt_2']);
  });
});

describe('segment cache', () => {
  it('never overwrites an existing key', () => {
    const { c, doc } = setup();
    c.cacheSegments([segment('k')]);
    c.cacheSegments([{ ...segment('k'), distanceMeters: 999 }]);
    expect(getRoomRoots(doc).segmentCache.get('k')!.distanceMeters).toBe(1);
  });

  it('prunes from more than 120 entries down to 85, sparing active keys', () => {
    const { c, doc } = setup();
    const cache = getRoomRoots(doc).segmentCache;
    c.cacheSegments(Array.from({ length: 120 }, (_, i) => segment(`k${i}`)));
    expect(cache.size).toBe(120);

    const active = ['k0', 'k1', 'k2', 'k120'];
    c.cacheSegments([segment('k120')], active);
    expect(cache.size).toBe(85);
    for (const key of active) expect(cache.has(key)).toBe(true);
    // Oldest inactive entries go first.
    expect(cache.has('k3')).toBe(false);
    expect(cache.has('k119')).toBe(true);
  });

  it('splits a very large batch across several transactions', () => {
    const { c, doc } = setup();
    let updates = 0;
    doc.on('update', () => updates++);
    const fat = Array.from({ length: 10 }, (_, i) => ({
      ...segment(`fat${i}`),
      encodedPath: 'x'.repeat(90_000),
    }));
    c.cacheSegments(fat);
    expect(updates).toBeGreaterThan(2);
    expect(getRoomRoots(doc).segmentCache.size).toBe(10);
  });
});

describe('undo / redo', () => {
  it('one step per action, with canUndo / canRedo tracking', () => {
    const { c, snap } = setup();
    let notified = 0;
    c.subscribeHistory(() => notified++);
    expect(c.getHistory()).toEqual({ canUndo: false, canRedo: false });

    c.addWaypoint(MAIN, 1, 1);
    c.addWaypoint(MAIN, 2, 2);
    c.setTitle('Named');
    expect(c.getHistory()).toEqual({ canUndo: true, canRedo: false });

    c.undo();
    expect(snap().meta.title).toBe('Untitled Course');
    expect(snap().mainWaypoints).toHaveLength(2);
    c.undo();
    expect(coords(snap().mainWaypoints)).toBe('1,1');
    expect(c.getHistory()).toEqual({ canUndo: true, canRedo: true });
    c.undo();
    expect(snap().mainWaypoints).toEqual([]);
    expect(c.getHistory()).toEqual({ canUndo: false, canRedo: true });

    c.redo();
    c.redo();
    expect(coords(snap().mainWaypoints)).toBe('1,1 2,2');
    c.redo();
    expect(snap().meta.title).toBe('Named');
    expect(c.getHistory()).toEqual({ canUndo: true, canRedo: false });
    expect(notified).toBeGreaterThan(0);
  });

  it('multi-part actions undo as a single step', () => {
    const { c, snap } = setup();
    for (const n of [1, 2, 3]) c.addWaypoint(MAIN, n, n);
    const ids = snap().mainWaypoints.map((w) => w.id);

    c.reverseRoute(MAIN);
    c.undo();
    expect(snap().mainWaypoints.map((w) => w.id)).toEqual(ids);

    c.makeOutAndBack(MAIN);
    expect(snap().mainWaypoints).toHaveLength(5);
    c.undo();
    expect(snap().mainWaypoints.map((w) => w.id)).toEqual(ids);

    c.clearRoute(MAIN);
    c.undo();
    expect(coords(snap().mainWaypoints)).toBe('1,1 2,2 3,3');

    c.createVariant(variant('var_a', 1, { preferLaneways: true }));
    c.adoptVariantAsMain('var_a');
    c.undo();
    expect(coords(snap().mainWaypoints)).toBe('1,1 2,2 3,3');
    expect(snap().variants.map((v) => v.id)).toEqual(['var_a']);
    expect(snap().meta.preferLaneways).toBe(false);
  });

  it('appending many points (an imported track) is one undo step, on Main and on a variant', () => {
    const { c, snap } = setup();
    for (const n of [1, 2]) c.addWaypoint(MAIN, n, n);
    const batch = Array.from({ length: 60 }, (_, i) => ({ lng: 10 + i, lat: 10, mode: 'manual' as const }));
    c.appendWaypoints(MAIN, batch);
    expect(snap().mainWaypoints).toHaveLength(62);
    c.undo();
    expect(coords(snap().mainWaypoints)).toBe('1,1 2,2');
    c.redo();
    expect(snap().mainWaypoints).toHaveLength(62);

    c.createVariant(variant('var_a', 1));
    c.appendWaypoints('var_a', batch.slice(0, 5));
    expect(snap().variants[0]!.waypoints).toHaveLength(8);
    c.undo();
    expect(coords(snap().variants[0]!.waypoints)).toBe('1,1 2,2 3,3');
    expect(snap().mainWaypoints).toHaveLength(62);
  });

  it('a batch inserted before a point is one undo step, and re-modes the leg into that point', () => {
    const { c, snap } = setup();
    for (const n of [1, 2]) c.addWaypoint(MAIN, n, n);
    const [first] = snap().mainWaypoints;
    const batch = [8, 9].map((n) => ({ lng: n, lat: n, mode: 'manual' as const }));
    c.insertWaypoints(MAIN, first!.id, batch, 'direct');
    expect(coords(snap().mainWaypoints)).toBe('8,8 9,9 1,1 2,2');
    expect(snap().mainWaypoints.map((w) => w.modeFromPrev)).toEqual(['manual', 'manual', 'direct', 'trail']);
    c.undo();
    expect(coords(snap().mainWaypoints)).toBe('1,1 2,2');
    expect(snap().mainWaypoints[0]!.modeFromPrev).toBe('trail');

    c.createVariant(variant('var_a', 1));
    const second = snap().variants[0]!.waypoints[1]!;
    c.insertWaypoints('var_a', second.id, batch);
    expect(coords(snap().variants[0]!.waypoints)).toBe('1,1 8,8 9,9 2,2 3,3');
    c.insertWaypoints('var_a', 'gone', batch);
    expect(snap().variants[0]!.waypoints).toHaveLength(5);
  });

  it('default mode and segment caching never enter the undo stack', () => {
    const { c, snap } = setup();
    c.setDefaultMode('direct');
    c.cacheSegments([segment('k1')]);
    expect(c.getHistory().canUndo).toBe(false);

    c.addWaypoint(MAIN, 1, 1);
    c.setDefaultMode('manual');
    c.cacheSegments([segment('k2')]);
    c.undo();
    expect(snap().mainWaypoints).toEqual([]);
    expect(snap().meta.defaultMode).toBe('manual');
    expect(Object.keys(snap().sharedSegments).sort()).toEqual(['k1', 'k2']);
    expect(c.getHistory().canUndo).toBe(false);
  });

  it('no-op actions add no undo step', () => {
    const { c } = setup();
    c.renameVariant('missing', 'x');
    c.moveWaypoint(MAIN, 'missing', 1, 1);
    c.reverseRoute(MAIN);
    c.deleteComment('missing');
    expect(c.getHistory().canUndo).toBe(false);
  });

  it('undo only reverts your own edits, never a collaborator\'s', () => {
    const { a, b } = pair();
    a.c.addWaypoint(MAIN, 1, 1);
    b.c.addWaypoint(MAIN, 2, 2);
    b.c.setTitle('B named it');
    a.c.addWaypoint(MAIN, 3, 3);
    expect(coords(b.snap().mainWaypoints)).toBe('1,1 2,2 3,3');

    // B's edits arrived at A but are not on A's stack.
    a.c.undo();
    a.c.undo();
    expect(a.c.getHistory().canUndo).toBe(false);
    a.c.undo();
    expect(coords(a.snap().mainWaypoints)).toBe('2,2');
    expect(coords(b.snap().mainWaypoints)).toBe('2,2');
    expect(a.snap().meta.title).toBe('B named it');

    b.c.undo();
    expect(b.snap().meta.title).toBe('Untitled Course');
    b.c.undo();
    expect(a.snap().mainWaypoints).toEqual([]);
    expect(b.c.getHistory().canUndo).toBe(false);
  });

  it('undoing your move restores your previous position even after a collaborator moved it (as on Liveblocks)', () => {
    const { a, b } = pair();
    a.c.addWaypoint(MAIN, 1, 1);
    const id = a.snap().mainWaypoints[0]!.id;
    a.c.moveWaypoint(MAIN, id, 5, 5);
    b.c.moveWaypoint(MAIN, id, 9, 9);
    a.c.undo();
    // Exactly one step is undone: the waypoint A added must still exist.
    expect(coords(a.snap().mainWaypoints)).toBe('1,1');
    expect(coords(b.snap().mainWaypoints)).toBe('1,1');
    expect(a.c.getHistory()).toEqual({ canUndo: true, canRedo: true });
  });

  it('undoing your edit to a variant a collaborator also edited is still a single step', () => {
    const { a, b } = pair();
    a.c.createVariant(variant('var_a', 1));
    a.c.addWaypoint('var_a', 4, 4);
    b.c.addWaypoint('var_a', 5, 5);
    a.c.undo();
    expect(a.snap().variants).toHaveLength(1);
    expect(coords(a.snap().variants[0]!.waypoints)).toBe('1,1 2,2 3,3');
    expect(roomDocToJson(a.doc)).toEqual(roomDocToJson(b.doc));
  });
});

describe('convergence between two clients', () => {
  it('concurrent reverses converge with no duplicate or lost waypoint', () => {
    const { a, b, disconnect, reconnect } = pair();
    for (const n of [1, 2, 3]) a.c.addWaypoint(MAIN, n, n);
    const ids = a.snap().mainWaypoints.map((w) => w.id).sort();

    disconnect();
    a.c.reverseRoute(MAIN);
    b.c.reverseRoute(MAIN);
    b.c.addWaypoint(MAIN, 4, 4);
    reconnect();

    expect(roomDocToJson(a.doc)).toEqual(roomDocToJson(b.doc));
    const merged = a.snap().mainWaypoints.map((w) => w.id);
    expect(new Set(merged).size).toBe(merged.length);
    expect(merged).toHaveLength(4);
    expect(merged.filter((id) => ids.includes(id)).sort()).toEqual(ids);
    expect(a.snap().mainWaypoints.map((w) => w.id)).toEqual(b.snap().mainWaypoints.map((w) => w.id));
  });

  it('offline edits on both sides merge on reconnect', () => {
    const { a, b, disconnect, reconnect } = pair();
    disconnect();
    a.c.addWaypoint(MAIN, 1, 1);
    a.c.setTitle('A');
    b.c.addComment({ id: 'cmt_b', lng: 0, lat: 0, resolved: false, createdAt: 1, messages: [] });
    b.c.createVariant(variant('var_b', 1));
    reconnect();
    expect(roomDocToJson(a.doc)).toEqual(roomDocToJson(b.doc));
    expect(a.snap().variants).toHaveLength(1);
    expect(b.snap().mainWaypoints).toHaveLength(1);
    expect(b.snap().meta.title).toBe('A');
  });
});

describe('malformed records from another editor', () => {
  it('are skipped when reading, so one bad record cannot break the room for everyone', () => {
    const doc = new Y.Doc();
    const c = new RoomDocController(doc);
    const remote = new Y.Doc();
    const roots = getRoomRoots(remote);
    roots.comments.set('ok', { id: 'ok', lng: 1, lat: 2, resolved: false, createdAt: 1, messages: [] });
    roots.comments.set('bad', { id: 'bad', lng: 1, lat: 2, resolved: false, createdAt: 2 } as never);
    roots.variants.set('v', { id: 'v', name: 'x', waypoints: null } as never);
    roots.waypointsById.set('w', { id: 'w', lng: 'east', lat: 1, modeFromPrev: 'trail' } as never);
    roots.waypointOrder.push(['w']);
    roots.segmentCache.set('s', { encodedPath: 42 } as never);
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(remote));

    const snap = c.getSnapshot();
    expect(snap.comments.map((x) => x.id)).toEqual(['ok']);
    expect(snap.variants).toEqual([]);
    expect(snap.mainWaypoints).toEqual([]);
    expect(snap.sharedSegments).toEqual({});
  });
});
