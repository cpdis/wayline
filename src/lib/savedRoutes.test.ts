import { beforeEach, describe, expect, it } from 'vitest';
import {
  loadLocalSavedRoutes,
  mergeSavedRoutesState,
  saveLocalSavedRoutes,
  type SavedRouteSummary,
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
