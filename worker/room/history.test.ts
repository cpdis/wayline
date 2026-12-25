import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { getRoomRoots, seedRoomDefaults } from '../../shared/roomDoc';
import { snapshotFromDoc, summarizeVersion, type RouteVersionAuthor } from '../../shared/routeHistory';
import { buildLegKey } from '../../src/lib/routing';
import type { SyncedRouteSegment, Waypoint } from '../../src/types/route';
import { HISTORY_IDLE_MS, HISTORY_MAX_SESSION_MS, RouteHistory, versionsToPrune } from './history';
import { MemoryRoomStorage } from './testStorage';

const colin: RouteVersionAuthor = { userId: 'u1', name: 'Colin', color: '#EA580C', verified: true };
const guest: RouteVersionAuthor = { userId: 'anon-2', name: 'Guest', color: '#2563EB', verified: false };

function seg(from: Waypoint, to: Waypoint, key: string, path: string, distanceMeters: number): SyncedRouteSegment {
  return {
    key,
    fromId: from.id,
    toId: to.id,
    mode: to.modeFromPrev,
    sport: 'run',
    encodedPath: path,
    encodedElevations: '',
    distanceMeters,
    ascentMeters: 5,
    descentMeters: 5,
    durationSeconds: 60,
    provider: 'stadia-valhalla',
    maneuvers: [],
  };
}

function makeDoc(points: Waypoint[], paths: string[]): Y.Doc {
  const doc = new Y.Doc();
  seedRoomDefaults(doc);
  const roots = getRoomRoots(doc);
  doc.transact(() => {
    roots.meta.set('title', 'Marathon');
    for (const p of points) roots.waypointsById.set(p.id, p);
    roots.waypointOrder.push(points.map((p) => p.id));
    for (let i = 0; i < points.length - 1; i++) {
      const key = buildLegKey(points, i, 'run', { preferLaneways: false, preferRoads: false });
      roots.segmentCache.set(key, seg(points[i]!, points[i + 1]!, key, paths[i] ?? `p${i}`, 1000));
    }
  });
  return doc;
}

const A: Waypoint = { id: 'a', lng: 115.76, lat: -31.91, modeFromPrev: 'direct' };
const B: Waypoint = { id: 'b', lng: 115.77, lat: -31.91, modeFromPrev: 'direct' };
const C: Waypoint = { id: 'c', lng: 115.78, lat: -31.92, modeFromPrev: 'direct' };

describe('snapshotFromDoc', () => {
  it('captures points and the routed leg of each pair', () => {
    const s = snapshotFromDoc(makeDoc([A, B, C], ['ab', 'bc']));
    expect(s.waypoints.map((w) => w.id)).toEqual(['a', 'b', 'c']);
    expect(s.legs.map((l) => l?.encodedPath)).toEqual(['ab', 'bc']);
  });
});

describe('summarizeVersion', () => {
  it('tells a re-route with no point moved apart from point edits', () => {
    const before = snapshotFromDoc(makeDoc([A, B, C], ['ab', 'bc']));
    const rerouted = snapshotFromDoc(makeDoc([A, B, C], ['ab', 'bc-new']));
    const s = summarizeVersion(rerouted, before);
    expect(s).toMatchObject({ added: 0, removed: 0, moved: 0, rerouted: 1, distanceDeltaM: 0 });

    const moved = snapshotFromDoc(makeDoc([A, { ...B, lat: -31.9 }, C], ['ab2', 'bc2']));
    expect(summarizeVersion(moved, before)).toMatchObject({ moved: 1, rerouted: 0 });

    const added = snapshotFromDoc(makeDoc([A, B, C, { id: 'd', lng: 115.79, lat: -31.92, modeFromPrev: 'direct' }], ['ab', 'bc', 'cd']));
    expect(summarizeVersion(added, before)).toMatchObject({ added: 1, distanceDeltaM: 1000 });
  });
});

describe('RouteHistory', () => {
  it('opens one session per quiet period and records the authors', () => {
    const h = new RouteHistory(new MemoryRoomStorage());
    expect(h.noteWrite(colin, 1000)).toBe(true);
    expect(h.noteWrite(guest, 2000)).toBe(false);
    expect(h.noteWrite(colin, 3000)).toBe(false);
    expect(h.getPending()?.authors.map((a) => a.name)).toEqual(['Colin', 'Guest']);
    expect(h.dueAt()).toBe(3000 + HISTORY_IDLE_MS);
  });

  it('caps a long session at the maximum length', () => {
    const h = new RouteHistory(new MemoryRoomStorage());
    h.noteWrite(colin, 0);
    h.noteWrite(colin, HISTORY_MAX_SESSION_MS - 1000);
    expect(h.dueAt()).toBe(HISTORY_MAX_SESSION_MS);
  });

  it('survives a wake from hibernation', () => {
    const storage = new MemoryRoomStorage();
    new RouteHistory(storage).noteWrite(colin, 1000);
    expect(new RouteHistory(storage).getPending()?.firstAt).toBe(1000);
  });

  it('records versions, skips unchanged ones, and reads them back', async () => {
    const h = new RouteHistory(new MemoryRoomStorage());
    const doc = makeDoc([A, B, C], ['ab', 'bc']);
    h.recordBaselineSync(snapshotFromDoc(doc), 1000);
    expect(await h.record(snapshotFromDoc(doc), 'auto', [colin], 2000)).toBeNull();

    const changed = makeDoc([A, B, C], ['ab', 'bc-new']);
    const v = await h.record(snapshotFromDoc(changed), 'auto', [colin], 3000);
    expect(v?.summary.rerouted).toBe(1);

    const list = h.list();
    expect(list.map((x) => x.kind)).toEqual(['auto', 'baseline']);
    expect(list[0]?.authors[0]?.name).toBe('Colin');

    const baseline = await h.get(list[1]!.id);
    expect(baseline?.snapshot.legs[1]?.encodedPath).toBe('bc');
    const latest = await h.get(list[0]!.id);
    expect(latest?.snapshot.legs[1]?.encodedPath).toBe('bc-new');
  });

  it('labels the session after a restore announcement', async () => {
    const h = new RouteHistory(new MemoryRoomStorage());
    h.setRestoreIntent(4, 1000);
    expect(h.takeRestoreIntent(2000)).toBe(4);
    expect(h.takeRestoreIntent(2000)).toBeNull();
    h.setRestoreIntent(4, 0);
    expect(h.takeRestoreIntent(HISTORY_MAX_SESSION_MS + 1)).toBeNull();
  });
});

describe('versionsToPrune', () => {
  const DAY = 86_400_000;
  const now = 200 * DAY;
  it('keeps everything from the last week', () => {
    const rows = Array.from({ length: 50 }, (_, i) => ({ id: i + 1, createdAt: now - i * 3_600_000, kind: 'auto' as const }));
    expect(versionsToPrune(rows, now)).toEqual([]);
  });
  it('thins older versions to one a day, then one a week, but never restores', () => {
    const rows = [
      { id: 1, createdAt: now - 30 * DAY, kind: 'auto' as const },
      { id: 2, createdAt: now - 30 * DAY + 1000, kind: 'auto' as const },
      { id: 3, createdAt: now - 30 * DAY + 2000, kind: 'restore' as const },
      { id: 4, createdAt: now - 120 * DAY, kind: 'auto' as const },
      { id: 5, createdAt: now - 120 * DAY + DAY, kind: 'auto' as const },
    ];
    const dropped = versionsToPrune(rows, now);
    expect(dropped).toContain(1);
    expect(dropped).not.toContain(2);
    expect(dropped).not.toContain(3);
    expect(dropped.filter((id) => id === 4 || id === 5)).toHaveLength(Math.floor((now - 120 * DAY) / (7 * DAY)) === Math.floor((now - 119 * DAY) / (7 * DAY)) ? 1 : 0);
  });
  it('caps the total', () => {
    const rows = Array.from({ length: 10 }, (_, i) => ({ id: i + 1, createdAt: now - i, kind: 'auto' as const }));
    expect(versionsToPrune(rows, now, { keepAllMs: DAY, dailyUntilMs: 2 * DAY, maxVersions: 4 })).toEqual([5, 6, 7, 8, 9, 10]);
  });
});
