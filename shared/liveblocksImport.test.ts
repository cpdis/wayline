import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import {
  liveblocksStorageToDoc,
  normalizeLiveblocksStorage,
  unwrapPlainLson,
} from './liveblocksImport';
import {
  getRoomRoots,
  readMainWaypoints,
  ROOM_META_DEFAULTS,
  roomDocToJson,
  seedRoomDefaults,
} from './roomDoc';

const wp = (id: string, lng: number, lat: number, modeFromPrev = 'trail') => ({ id, lng, lat, modeFromPrev });

const segment = (key: string) => ({
  key,
  fromId: 'wp_a',
  toId: 'wp_b',
  mode: 'trail',
  sport: 'run',
  encodedPath: '_p~iF~ps|U_ulLnnqC',
  encodedElevations: 'AB',
  distanceMeters: 1200,
  ascentMeters: 10,
  descentMeters: 4,
  durationSeconds: 400,
  provider: 'stadia-valhalla',
  maneuvers: [{ lng: 115.8, lat: -31.9, instruction: 'Turn left', type: 15 }],
});

/** What `GET /v2/rooms/{id}/storage?format=json` returns for a current room. */
const CURRENT_JSON = {
  title: 'Kings Park Loop',
  sport: 'bike',
  defaultMode: 'direct',
  chaosMode: true,
  preferLaneways: true,
  preferRoads: false,
  routeLocked: false,
  waypointOrder: ['wp_a', 'wp_b', 'wp_c'],
  waypointsById: {
    wp_a: wp('wp_a', 115.83, -31.96),
    wp_b: wp('wp_b', 115.84, -31.95, 'direct'),
    wp_c: wp('wp_c', 115.85, -31.94, 'manual'),
  },
  variants: {
    var_1: {
      id: 'var_1',
      name: 'Zoë #1',
      color: '#16A34A',
      authorId: 'usr_1',
      authorName: 'Zoë',
      createdAt: 1700000000000,
      waypoints: [wp('wp_x', 115.8, -31.9), wp('wp_y', 115.81, -31.91, 'direct')],
      preferLaneways: true,
      preferHills: false,
    },
  },
  comments: {
    cmt_1: {
      id: 'cmt_1',
      lng: 115.84,
      lat: -31.95,
      resolved: true,
      createdAt: 1700000001000,
      messages: [
        { id: 'msg_1', authorId: 'usr_1', authorName: 'Zoë', authorColor: '#16A34A', text: 'Water here', createdAt: 1700000001000 },
        { id: 'msg_2', authorId: 'usr_2', authorName: 'Sam', authorColor: '#2563EB', text: '👍', createdAt: 1700000002000 },
      ],
    },
  },
  segmentCache: { 'wp_a>wp_b:trail:run': segment('wp_a>wp_b:trail:run') },
};

/** The same room in the default "plain LSON" REST format. */
const CURRENT_PLAIN_LSON = {
  liveblocksType: 'LiveObject',
  data: {
    ...CURRENT_JSON,
    waypointOrder: { liveblocksType: 'LiveList', data: CURRENT_JSON.waypointOrder },
    waypointsById: { liveblocksType: 'LiveMap', data: CURRENT_JSON.waypointsById },
    variants: { liveblocksType: 'LiveMap', data: CURRENT_JSON.variants },
    comments: { liveblocksType: 'LiveMap', data: CURRENT_JSON.comments },
    segmentCache: { liveblocksType: 'LiveMap', data: CURRENT_JSON.segmentCache },
  },
};

describe('normalizeLiveblocksStorage', () => {
  it('imports a current room losslessly from format=json', () => {
    expect(normalizeLiveblocksStorage(CURRENT_JSON)).toEqual(CURRENT_JSON);
  });

  it('imports the plain-LSON format identically', () => {
    expect(unwrapPlainLson(CURRENT_PLAIN_LSON)).toEqual(CURRENT_JSON);
    expect(normalizeLiveblocksStorage(CURRENT_PLAIN_LSON)).toEqual(CURRENT_JSON);
  });

  it('handles a legacy room: plain-array order, no variants/segmentCache/prefs', () => {
    const legacy = {
      title: 'Old Course',
      sport: 'run',
      defaultMode: 'trail',
      chaosMode: false,
      waypointOrder: ['wp_a', 'wp_b'],
      waypointsById: { wp_a: wp('wp_a', 1, 2), wp_b: wp('wp_b', 3, 4) },
      comments: {},
    };
    expect(normalizeLiveblocksStorage(legacy)).toEqual({
      ...legacy,
      preferLaneways: false,
      preferRoads: false,
      routeLocked: false,
      variants: {},
      segmentCache: {},
    });
  });

  it('drops order entries with no waypoint, de-duplicates ids, and drops unordered waypoints', () => {
    const out = normalizeLiveblocksStorage({
      ...CURRENT_JSON,
      waypointOrder: ['wp_a', 'ghost', 'wp_b', 'wp_a', 42, null, 'wp_b'],
      waypointsById: {
        wp_a: wp('wp_a', 1, 2),
        wp_b: wp('wp_b', 3, 4),
        orphan: wp('orphan', 5, 6),
      },
    });
    expect(out.waypointOrder).toEqual(['wp_a', 'wp_b']);
    expect(Object.keys(out.waypointsById)).toEqual(['wp_a', 'wp_b']);
  });

  it('defaults or drops malformed fields instead of throwing', () => {
    const out = normalizeLiveblocksStorage({
      title: 42,
      sport: 'swim',
      defaultMode: 'teleport',
      chaosMode: 'yes',
      waypointOrder: 'wp_a',
      waypointsById: {
        wp_a: { id: 'different', lng: 1, lat: 2, modeFromPrev: 'nope' },
        bad1: { lng: 'x', lat: 2 },
        bad2: null,
        bad3: { lng: NaN, lat: 1 },
      },
      variants: {
        var_ok: { name: '', color: 'red', waypoints: [wp('a', 1, 2), wp('a', 9, 9), { id: 'b' }, 'junk'], preferRoads: 'no' },
        var_bad: 'nope',
      },
      comments: {
        cmt_ok: { lng: 1, lat: 2, messages: [{ id: 'm', text: 'hi' }, { id: 'n' }, null] },
        cmt_bad: { lng: 1 },
      },
      segmentCache: { good: segment('good'), bad: { key: 'bad' }, worse: 7 },
    });
    expect(out.title).toBe(ROOM_META_DEFAULTS.title);
    expect(out.sport).toBe('run');
    expect(out.defaultMode).toBe('trail');
    expect(out.chaosMode).toBe(true);
    // No valid order → no reachable waypoints.
    expect(out.waypointOrder).toEqual([]);
    expect(out.waypointsById).toEqual({});
    expect(out.variants).toEqual({
      var_ok: {
        id: 'var_ok',
        name: 'Alt',
        color: '#2563EB',
        authorId: '',
        authorName: '',
        createdAt: 0,
        waypoints: [wp('a', 1, 2)],
      },
    });
    expect(out.comments).toEqual({
      cmt_ok: {
        id: 'cmt_ok',
        lng: 1,
        lat: 2,
        resolved: false,
        createdAt: 0,
        messages: [{ id: 'm', authorId: '', authorName: '', authorColor: '#2563EB', text: 'hi', createdAt: 0 }],
      },
    });
    expect(Object.keys(out.segmentCache)).toEqual(['good']);
  });

  it('keys waypoints by their map key and repairs a mismatched id', () => {
    const out = normalizeLiveblocksStorage({
      waypointOrder: ['wp_a'],
      waypointsById: { wp_a: { id: 'stale', lng: 1, lat: 2, modeFromPrev: 'manual' } },
    });
    expect(out.waypointsById.wp_a).toEqual(wp('wp_a', 1, 2, 'manual'));
  });

  it('treats an empty storage object as a new room with defaults', () => {
    const empty = { ...ROOM_META_DEFAULTS, waypointOrder: [], waypointsById: {}, variants: {}, comments: {}, segmentCache: {} };
    expect(normalizeLiveblocksStorage({})).toEqual(empty);
    expect(normalizeLiveblocksStorage({ liveblocksType: 'LiveObject', data: {} })).toEqual(empty);
  });

  it('throws when the payload is not an object', () => {
    for (const bad of [null, [], 'x', 3]) {
      expect(() => normalizeLiveblocksStorage(bad)).toThrow();
    }
  });
});

describe('liveblocksStorageToDoc', () => {
  it('produces a Yjs document that exports back to the same room', () => {
    const doc = liveblocksStorageToDoc(CURRENT_PLAIN_LSON);
    expect(roomDocToJson(doc)).toEqual(CURRENT_JSON);

    const roots = getRoomRoots(doc);
    expect(roots.waypointOrder).toBeInstanceOf(Y.Array);
    expect(readMainWaypoints(roots).map((w) => w.id)).toEqual(['wp_a', 'wp_b', 'wp_c']);
  });

  it('survives a binary round trip into another document', () => {
    const target = new Y.Doc();
    Y.applyUpdate(target, Y.encodeStateAsUpdate(liveblocksStorageToDoc(CURRENT_JSON)));
    expect(roomDocToJson(target)).toEqual(CURRENT_JSON);
  });
});

describe('room defaults', () => {
  it('seeds exactly the LiveblocksRoomShell initialStorage values and never overwrites', () => {
    const doc = new Y.Doc();
    seedRoomDefaults(doc);
    expect(roomDocToJson(doc)).toEqual({
      title: 'Untitled Course',
      sport: 'run',
      defaultMode: 'trail',
      chaosMode: false,
      preferLaneways: false,
      preferRoads: false,
      routeLocked: false,
      waypointOrder: [],
      waypointsById: {},
      variants: {},
      comments: {},
      segmentCache: {},
    });

    getRoomRoots(doc).meta.set('title', 'Mine');
    seedRoomDefaults(doc);
    expect(roomDocToJson(doc).title).toBe('Mine');
  });

  it('readers skip duplicate and dangling order ids', () => {
    const doc = new Y.Doc();
    const roots = getRoomRoots(doc);
    roots.waypointsById.set('a', wp('a', 1, 2) as never);
    roots.waypointsById.set('b', wp('b', 3, 4) as never);
    roots.waypointOrder.push(['a', 'gone', 'b', 'a']);
    expect(readMainWaypoints(roots).map((w) => w.id)).toEqual(['a', 'b']);
  });
});
