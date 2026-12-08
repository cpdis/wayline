import { beforeEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_LIBRARY_FILTER,
  applyPushResult,
  filterSavedRoutes,
  isSavedRouteRejectedError,
  isUnknownLibraryColumnError,
  libraryColumnsAvailable,
  listFolders,
  loadLocalSavedRoutes,
  mergeAndFetchCloudRoutes,
  mergeSavedRoutesState,
  normalizeTags,
  parseTagInput,
  pushRoutesToCloud,
  resetLibraryColumnsStateForTests,
  saveLocalSavedRoutes,
  toCloudRow,
  type CloudError,
  type CloudSavedRouteRow,
  type SavedRouteSummary,
  type SavedRoutesCloud,
} from './savedRoutes';

function makeRoute(
  roomId: string,
  overrides: Partial<SavedRouteSummary> = {}
): SavedRouteSummary {
  return {
    roomId,
    title: 'Subiaco Loop',
    sport: 'run',
    distanceMeters: 10_000,
    ascentMeters: 85,
    waypointCount: 6,
    pinned: false,
    updatedAt: '2026-12-06T01:00:00.000Z',
    folder: null,
    tags: [],
    ...overrides,
  };
}

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.get(key) ?? null;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, value);
    },
  };
}

describe('savedRoutes LWW + tombstone merge and user isolation (SavedRoutesSync.tla)', () => {
  beforeEach(() => {
    Object.defineProperty(globalThis, 'localStorage', {
      value: createMemoryStorage(),
      configurable: true,
      writable: true,
    });
  });

  it('honors strict LWW on pinned so a newer local unpin sticks instead of reverting to pinned', () => {
    const cloud = [
      makeRoute('room_alpha1', {
        pinned: true,
        updatedAt: '2026-12-06T01:00:00.000Z',
      }),
    ];
    const local = [
      makeRoute('room_alpha1', {
        pinned: false,
        updatedAt: '2026-12-06T01:05:00.000Z',
      }),
    ];

    const res = mergeSavedRoutesState(local, cloud, {});
    expect(res.merged).toHaveLength(1);
    expect(res.merged[0]?.pinned).toBe(false);
    expect(res.toPushToCloud).toHaveLength(1);
    expect(res.toPushToCloud[0]?.pinned).toBe(false);
  });

  it('suppresses cloud rows covered by a local deletion tombstone and schedules cloud delete', () => {
    const cloud = [
      makeRoute('room_deleted', {
        updatedAt: '2026-12-06T01:00:00.000Z',
      }),
      makeRoute('room_kept01', {
        updatedAt: '2026-12-06T01:00:00.000Z',
      }),
    ];
    const tombstones = {
      room_deleted: '2026-12-06T01:10:00.000Z',
    };

    const res = mergeSavedRoutesState([], cloud, tombstones);
    expect(res.merged.map((r) => r.roomId)).toEqual(['room_kept01']);
    expect(res.toDeleteFromCloud).toEqual(['room_deleted']);
    expect(res.nextTombstones.room_deleted).toBe('2026-12-06T01:10:00.000Z');
  });

  it('allows a strictly newer remote re-save to supersede an older deletion tombstone', () => {
    const cloud = [
      makeRoute('room_resaved', {
        title: 'Freshly Re-saved Route',
        updatedAt: '2026-12-06T02:00:00.000Z',
      }),
    ];
    const tombstones = {
      room_resaved: '2026-12-06T01:10:00.000Z',
    };

    const res = mergeSavedRoutesState([], cloud, tombstones);
    expect(res.merged).toHaveLength(1);
    expect(res.merged[0]?.roomId).toBe('room_resaved');
    expect(res.toDeleteFromCloud).toEqual([]);
    expect(res.nextTombstones.room_resaved).toBeUndefined();
  });

  it('isolates saved routes in localStorage strictly by userId scope (no cross-account room leak)', () => {
    const aliceRoute = makeRoute('alice_secret_room', { title: "Alice's Private Loop" });
    const anonRoute = makeRoute('anon_guest_room', { title: 'Guest Loop' });

    saveLocalSavedRoutes([aliceRoute], 'user-alice');
    saveLocalSavedRoutes([anonRoute], null);

    // Bob signing in on the same device must NOT see Alice's user-scoped routes
    expect(loadLocalSavedRoutes('user-bob')).toEqual([]);
    // Alice sees only Alice's routes
    expect(loadLocalSavedRoutes('user-alice').map((r) => r.roomId)).toEqual(['alice_secret_room']);
    // Anonymous scope sees only anonymous routes
    expect(loadLocalSavedRoutes(null).map((r) => r.roomId)).toEqual(['anon_guest_room']);
  });
});

// ---------------------------------------------------------------------------
// Route library (folders / tags), cloud cap handling and schema fallback
// ---------------------------------------------------------------------------

const CAP_ERROR: CloudError = {
  code: 'P0001',
  message: 'saved_route_limit: free accounts can sync up to 10 routes',
};
const NO_COLUMN_ERROR: CloudError = {
  code: 'PGRST204',
  message: "Could not find the 'folder' column of 'saved_routes' in the schema cache",
};

/**
 * In-memory stand-in for the `saved_routes` table: optional route-library columns, a free-plan
 * insert cap like the Postgres trigger (existing rows may always be updated), and a call log.
 */
function createFakeCloud(opts: { hasLibraryColumns: boolean; cap: number | null; userId?: string }) {
  const rows = new Map<string, CloudSavedRouteRow>();
  const calls: { op: string; columns?: string; rooms?: string[] }[] = [];
  const unknownColumn = (keys: string[]) =>
    !opts.hasLibraryColumns && keys.some((k) => k === 'folder' || k === 'tags');
  const cloud: SavedRoutesCloud = {
    async select(_userId, columns) {
      calls.push({ op: 'select', columns });
      if (unknownColumn(columns.split(',').map((c) => c.trim()))) {
        return { data: null, error: { code: '42703', message: 'column saved_routes.folder does not exist' } };
      }
      return { data: [...rows.values()].map((r) => ({ ...r })), error: null };
    },
    async upsert(batch) {
      calls.push({ op: 'upsert', rooms: batch.map((r) => r.room_id) });
      if (batch.some((r) => unknownColumn(Object.keys(r)))) return { error: NO_COLUMN_ERROR };
      const newOnes = batch.filter((r) => !rows.has(r.room_id));
      if (opts.cap !== null && rows.size + newOnes.length > opts.cap && newOnes.length > 0) {
        return { error: CAP_ERROR }; // statement-level: nothing in the batch is written
      }
      for (const r of batch) rows.set(r.room_id, { ...r });
      return { error: null };
    },
    async remove(_userId, roomIds) {
      calls.push({ op: 'remove', rooms: roomIds });
      for (const id of roomIds) rows.delete(id);
      return { error: null };
    },
  };
  return { cloud, rows, calls };
}

function minutes(n: number): string {
  return new Date(Date.parse('2026-12-06T00:00:00.000Z') + n * 60_000).toISOString();
}

describe('route library fields follow the row (LWW) and tombstones', () => {
  beforeEach(() => resetLibraryColumnsStateForTests());

  it('takes folder and tags from the newer side, including clearing them', () => {
    const cloud = [makeRoute('r1', { folder: 'Gravel', tags: ['hills'], updatedAt: minutes(1) })];
    const localNewer = [makeRoute('r1', { folder: null, tags: [], updatedAt: minutes(2) })];
    const a = mergeSavedRoutesState(localNewer, cloud, {});
    expect(a.merged[0]?.folder).toBeNull();
    expect(a.merged[0]?.tags).toEqual([]);
    expect(a.toPushToCloud.map((r) => r.roomId)).toEqual(['r1']);

    const localOlder = [makeRoute('r1', { folder: 'Old', tags: ['x'], updatedAt: minutes(0) })];
    const b = mergeSavedRoutesState(localOlder, cloud, {});
    expect(b.merged[0]?.folder).toBe('Gravel');
    expect(b.merged[0]?.tags).toEqual(['hills']);
    expect(b.toPushToCloud).toEqual([]);
  });

  it('a tombstone suppresses a foldered cloud row just like any other row', () => {
    const cloud = [makeRoute('r1', { folder: 'Perth Long Runs', updatedAt: minutes(1) })];
    const res = mergeSavedRoutesState([], cloud, { r1: minutes(2) });
    expect(res.merged).toEqual([]);
    expect(res.toDeleteFromCloud).toEqual(['r1']);
  });

  it('round-trips folder/tags through local storage and normalises junk', () => {
    Object.defineProperty(globalThis, 'localStorage', {
      value: createMemoryStorage(),
      configurable: true,
      writable: true,
    });
    localStorage.setItem(
      'wayline:saved_routes_v1',
      JSON.stringify([
        { roomId: 'legacy_room', title: 'Old entry without library fields' },
        { roomId: 'r2', folder: '  Gravel   rides ', tags: ['#Hills', 'hills', ' ', 7], cloudRejected: true },
      ])
    );
    const loaded = loadLocalSavedRoutes(null);
    const legacy = loaded.find((r) => r.roomId === 'legacy_room');
    const r2 = loaded.find((r) => r.roomId === 'r2');
    expect(legacy?.folder).toBeNull();
    expect(legacy?.tags).toEqual([]);
    expect(r2?.folder).toBe('Gravel rides');
    expect(r2?.tags).toEqual(['Hills']);
    expect(r2?.cloudRejected).toBe(true);
  });

  it('never sends the local-only cloudRejected flag, and omits library columns when told to', () => {
    const r = makeRoute('r1', { folder: 'Gravel', tags: ['a'], cloudRejected: true });
    const withLib = toCloudRow('u1', r, true);
    expect(withLib).not.toHaveProperty('cloudRejected');
    expect(withLib.folder).toBe('Gravel');
    expect(withLib.tags).toEqual(['a']);
    const without = toCloudRow('u1', r, false);
    expect(without).not.toHaveProperty('folder');
    expect(without).not.toHaveProperty('tags');
  });

  it('parses tag input', () => {
    expect(parseTagInput('gravel, long run , #Hills,, gravel')).toEqual(['gravel', 'long run', 'Hills']);
    expect(normalizeTags(Array.from({ length: 30 }, (_, i) => `t${i}`))).toHaveLength(12);
  });
});

describe('free cloud cap: refused routes stay local, flagged, and are not retried in a loop', () => {
  beforeEach(() => resetLibraryColumnsStateForTests());

  it('classifies errors', () => {
    expect(isSavedRouteRejectedError(CAP_ERROR)).toBe(true);
    expect(isSavedRouteRejectedError({ code: '42501', message: 'new row violates row-level security policy' })).toBe(true);
    expect(isSavedRouteRejectedError({ message: 'Failed to fetch' })).toBe(false);
    expect(isUnknownLibraryColumnError(NO_COLUMN_ERROR)).toBe(true);
    expect(isUnknownLibraryColumnError({ code: '42703', message: 'column saved_routes.tags does not exist' })).toBe(true);
    expect(isUnknownLibraryColumnError(CAP_ERROR)).toBe(false);
  });

  it('fills the free slots newest first, then marks the rest without further requests', async () => {
    const { cloud, rows, calls } = createFakeCloud({ hasLibraryColumns: true, cap: 10 });
    for (let i = 0; i < 8; i++) rows.set(`old${i}`, toCloudRow('u1', makeRoute(`old${i}`), true));
    const fresh = Array.from({ length: 5 }, (_, i) => makeRoute(`new${i}`, { updatedAt: minutes(10 + i) }));
    const res = await pushRoutesToCloud(cloud, 'u1', fresh, new Set(rows.keys()));
    // Newest two fit (new4, new3); new2 is refused; new1/new0 are marked without a request.
    expect([...res.synced].sort()).toEqual(['new3', 'new4']);
    expect([...res.rejected].sort()).toEqual(['new0', 'new1', 'new2']);
    expect(rows.size).toBe(10);
    const upserts = calls.filter((c) => c.op === 'upsert');
    expect(upserts).toHaveLength(1 + 3); // one refused batch, then three single attempts
    expect(upserts.map((c) => c.rooms?.join())).toEqual(['new4,new3,new2,new1,new0', 'new4', 'new3', 'new2']);
  });

  it('updates to existing rows beyond the cap still go through (grandfathered rows)', async () => {
    const { cloud, rows } = createFakeCloud({ hasLibraryColumns: true, cap: 10 });
    for (let i = 0; i < 14; i++) rows.set(`g${i}`, toCloudRow('u1', makeRoute(`g${i}`), true));
    const edit = makeRoute('g13', { title: 'Renamed', updatedAt: minutes(30) });
    const res = await pushRoutesToCloud(cloud, 'u1', [edit], new Set(rows.keys()));
    expect([...res.synced]).toEqual(['g13']);
    expect(rows.get('g13')?.title).toBe('Renamed');
  });

  it('a previously refused route costs one request per sync, not a batch plus retries', async () => {
    const { cloud, rows, calls } = createFakeCloud({ hasLibraryColumns: true, cap: 10 });
    for (let i = 0; i < 10; i++) rows.set(`old${i}`, toCloudRow('u1', makeRoute(`old${i}`), true));
    const pending = [
      makeRoute('a', { cloudRejected: true, updatedAt: minutes(5) }),
      makeRoute('b', { cloudRejected: true, updatedAt: minutes(4) }),
    ];
    const res = await pushRoutesToCloud(cloud, 'u1', pending, new Set(rows.keys()));
    expect(calls.filter((c) => c.op === 'upsert')).toHaveLength(1);
    expect([...res.rejected].sort()).toEqual(['a', 'b']);
  });

  it('a transient failure leaves routes unflagged so the next sync can try again', async () => {
    const cloud: SavedRoutesCloud = {
      select: async () => ({ data: [], error: null }),
      upsert: async () => ({ error: { message: 'Failed to fetch' } }),
      remove: async () => ({ error: null }),
    };
    const res = await pushRoutesToCloud(cloud, 'u1', [makeRoute('x')], new Set());
    expect(res.rejected.size).toBe(0);
    expect(res.synced.size).toBe(0);
  });

  it('full sync keeps every local route, flags the refused ones, and unflags once synced', async () => {
    const { cloud, rows } = createFakeCloud({ hasLibraryColumns: true, cap: 10 });
    for (let i = 0; i < 10; i++) rows.set(`c${i}`, toCloudRow('u1', makeRoute(`c${i}`), true));
    const local = [makeRoute('mine1', { updatedAt: minutes(50) }), makeRoute('mine2', { updatedAt: minutes(51) })];
    const first = await mergeAndFetchCloudRoutes(cloud, 'u1', local, [], {});
    expect(first.merged).toHaveLength(12);
    expect(first.merged.filter((r) => r.cloudRejected).map((r) => r.roomId).sort()).toEqual(['mine1', 'mine2']);

    // The user frees a slot (or upgrades): the next sync stores one and unflags it.
    rows.delete('c0');
    const second = await mergeAndFetchCloudRoutes(cloud, 'u1', first.merged.filter((r) => r.roomId !== 'c0'), [], {
      c0: minutes(60),
    });
    expect(second.merged.find((r) => r.roomId === 'mine2')?.cloudRejected).toBeUndefined();
    expect(second.merged.find((r) => r.roomId === 'mine1')?.cloudRejected).toBe(true);
    expect(rows.has('mine2')).toBe(true);
  });

  it('applyPushResult returns the same array when nothing changes', () => {
    const list = [makeRoute('a')];
    expect(applyPushResult(list, { synced: new Set(['a']), rejected: new Set() })).toBe(list);
  });
});

describe('unknown folder/tags columns fall back for the session', () => {
  beforeEach(() => resetLibraryColumnsStateForTests());

  it('retries the select and the upsert without the library columns, then stops asking', async () => {
    const { cloud, rows, calls } = createFakeCloud({ hasLibraryColumns: false, cap: null });
    rows.set('c1', toCloudRow('u1', makeRoute('c1', { updatedAt: minutes(1) }), false));
    const local = [makeRoute('l1', { folder: 'Gravel', updatedAt: minutes(2) })];
    const res = await mergeAndFetchCloudRoutes(cloud, 'u1', local, [], {});
    expect(res.merged.map((r) => r.roomId).sort()).toEqual(['c1', 'l1']);
    expect(rows.has('l1')).toBe(true);
    expect(rows.get('l1')).not.toHaveProperty('folder');
    expect(libraryColumnsAvailable()).toBe(false);
    // Local copy keeps the folder even though the cloud cannot store it.
    expect(res.merged.find((r) => r.roomId === 'l1')?.folder).toBe('Gravel');

    calls.length = 0;
    await mergeAndFetchCloudRoutes(cloud, 'u1', res.merged, [], {});
    expect(calls[0]).toEqual({ op: 'select', columns: expect.not.stringContaining('folder') });
    expect(calls.filter((c) => c.op === 'select')).toHaveLength(1);
  });

  it('keeps using the columns when they exist', async () => {
    const { cloud, rows } = createFakeCloud({ hasLibraryColumns: true, cap: null });
    const local = [makeRoute('l1', { folder: 'Gravel', tags: ['hills'], updatedAt: minutes(2) })];
    await mergeAndFetchCloudRoutes(cloud, 'u1', local, [], {});
    expect(rows.get('l1')?.folder).toBe('Gravel');
    expect(rows.get('l1')?.tags).toEqual(['hills']);
    expect(libraryColumnsAvailable()).toBe(true);
  });
});

describe('route library search and filters', () => {
  const routes = [
    makeRoute('a', { title: 'Kings Park Loop', sport: 'run', distanceMeters: 8_000, pinned: true, folder: 'Perth Long Runs', tags: ['hills'] }),
    makeRoute('b', { title: 'Swan River 30k', sport: 'run', distanceMeters: 30_000, folder: 'perth long runs', tags: ['long', 'flat'] }),
    makeRoute('c', { title: 'Gravel Grinder', sport: 'bike', distanceMeters: 80_000, folder: 'Gravel', tags: ['gravel'] }),
    makeRoute('d', { title: 'Hill Repeats', sport: 'run', distanceMeters: 12_000 }),
  ];
  const ids = (rs: SavedRouteSummary[]) => rs.map((r) => r.roomId);

  it('lists folders deduped case-insensitively and sorted', () => {
    expect(listFolders(routes)).toEqual(['Gravel', 'Perth Long Runs']);
  });

  it('searches title, folder and tags; every term must match; #tag matches tag prefixes', () => {
    expect(ids(filterSavedRoutes(routes, { ...DEFAULT_LIBRARY_FILTER, query: 'hill' }))).toEqual(['a', 'd']);
    expect(ids(filterSavedRoutes(routes, { ...DEFAULT_LIBRARY_FILTER, query: 'perth 30k' }))).toEqual(['b']);
    expect(ids(filterSavedRoutes(routes, { ...DEFAULT_LIBRARY_FILTER, query: '#fl' }))).toEqual(['b']);
    expect(ids(filterSavedRoutes(routes, { ...DEFAULT_LIBRARY_FILTER, query: '  ' }))).toEqual(['a', 'b', 'c', 'd']);
  });

  it('filters by pinned, folder, sport and distance bucket', () => {
    expect(ids(filterSavedRoutes(routes, { ...DEFAULT_LIBRARY_FILTER, folder: { kind: 'pinned' } }))).toEqual(['a']);
    expect(
      ids(filterSavedRoutes(routes, { ...DEFAULT_LIBRARY_FILTER, folder: { kind: 'folder', name: 'PERTH LONG RUNS' } }))
    ).toEqual(['a', 'b']);
    expect(ids(filterSavedRoutes(routes, { ...DEFAULT_LIBRARY_FILTER, sport: 'bike' }))).toEqual(['c']);
    expect(ids(filterSavedRoutes(routes, { ...DEFAULT_LIBRARY_FILTER, distance: 'short' }))).toEqual(['a']);
    expect(ids(filterSavedRoutes(routes, { ...DEFAULT_LIBRARY_FILTER, distance: 'medium' }))).toEqual(['d']);
    expect(ids(filterSavedRoutes(routes, { ...DEFAULT_LIBRARY_FILTER, distance: 'long' }))).toEqual(['b']);
    expect(ids(filterSavedRoutes(routes, { ...DEFAULT_LIBRARY_FILTER, distance: 'xlong' }))).toEqual(['c']);
    // Miles: < 5 mi is under 8.05 km, so the 8 km loop is still "short"
    expect(ids(filterSavedRoutes(routes, { ...DEFAULT_LIBRARY_FILTER, distance: 'short' }, 'mi'))).toEqual(['a']);
  });
});
