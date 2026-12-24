import { describe, expect, it, vi } from 'vitest';
import type { RouteSegment, Waypoint } from '../types/route';
import type { AppendWaypointInput } from '../sync/RoomContext';
import type { LngLat } from './appendImport';
import {
  closestRouteSpot,
  isLoopTrack,
  lineMeters,
  nearestOnLine,
  orientTrack,
  planAfterRoute,
  planAtSpot,
  planBeforeRoute,
  planFromStart,
  seedConnectPlan,
  type ConnectOptions,
} from './connectImport';
import { haversineMeters } from './geo';
import { insertPointsBefore } from './insertPoints';
import { toExactTrace, type TrackPoint } from './routeImport';
import { getImmediateSegments } from './routing';

const LAT0 = 44.05;
const LNG0 = -121.3;
const M = (Math.PI / 180) * 6371000;
/** A point `east`, `north` metres from the origin. */
const at = (east: number, north: number): LngLat => ({
  lng: LNG0 + east / (M * Math.cos((LAT0 * Math.PI) / 180)),
  lat: LAT0 + north / M,
});
const dist = (a: LngLat, b: LngLat) => haversineMeters(a.lng, a.lat, b.lng, b.lat);

/** Straight runs between corners, one point about every 20 m, height rising with distance. */
function track(corners: [number, number][]): TrackPoint[] {
  const out: TrackPoint[] = [];
  let ele = 1000;
  corners.slice(1).forEach(([x1, y1], i) => {
    const [x0, y0] = corners[i]!;
    const n = Math.max(1, Math.round(Math.hypot(x1 - x0, y1 - y0) / 20));
    for (let k = i === 0 ? 0 : 1; k <= n; k++) {
      out.push({ ...at(x0 + ((x1 - x0) * k) / n, y0 + ((y1 - y0) * k) / n), ele: (ele += 0.5) });
    }
  });
  return out;
}

/** An 8 km square loop whose ends are 30 m apart, like a planned route closed on a footpath. */
const LOOP = track([[0, 0], [2000, 0], [2000, 2000], [0, 2000], [0, 30]]);
const ONE_WAY = track([[0, 0], [3000, 0]]);

const wp = (id: string, p: LngLat, modeFromPrev: Waypoint['modeFromPrev'] = 'trail'): Waypoint => ({ id, ...p, modeFromPrev });
const asWaypoints = (points: AppendWaypointInput[]): Waypoint[] =>
  points.map((p, i) => ({ id: `n${i}`, lng: p.lng, lat: p.lat, modeFromPrev: p.mode }));

const opts = (points: readonly TrackPoint[], extra: Partial<ConnectOptions> = {}): ConnectOptions => ({
  body: { kind: 'exact', trace: toExactTrace(points) },
  sport: 'run',
  defaultMode: 'trail',
  remixMode: 'trail',
  connector: 'route',
  ...extra,
});

function shared(plan: { exact: { segments: RouteSegment[] }[] }): Record<string, RouteSegment> {
  return Object.fromEntries(plan.exact.flatMap((e) => e.segments).map((s) => [s.key, s]));
}

describe('nearestOnLine', () => {
  it('finds a spot inside a hop, with its distance along the line', () => {
    const spot = nearestOnLine([at(0, 0), at(1000, 0), at(1000, 1000)], at(400, 90))!;
    expect(spot.index).toBe(0);
    expect(spot.t).toBeCloseTo(0.4, 3);
    expect(spot.distanceMeters).toBeCloseTo(90, 0);
    expect(spot.alongMeters).toBeCloseTo(400, 0);
  });

  it('takes the first pass over a stretch run twice', () => {
    const outAndBack = [at(0, 0), at(500, 0), at(1000, 0), at(1000, 2), at(500, 2), at(0, 2)];
    expect(nearestOnLine(outAndBack, at(500, 60))!.index).toBe(0);
  });

  it('handles an empty line and a single point', () => {
    expect(nearestOnLine([], at(0, 0))).toBeNull();
    expect(nearestOnLine([at(0, 0)], at(100, 0))!.distanceMeters).toBeCloseTo(100, 0);
  });
});

describe('orientTrack', () => {
  it('tells loops from one-way tracks', () => {
    expect(isLoopTrack(LOOP)).toBe(true);
    expect(isLoopTrack(ONE_WAY)).toBe(false);
  });

  it('turns a loop round to start and end at its nearest point, losing nothing', () => {
    const near = at(2300, 1010);
    const run = orientTrack(LOOP, { reverse: false, near });
    const first = run.points[0]!;
    expect(dist(first, at(2000, 1010))).toBeLessThan(1);
    expect(dist(run.points.at(-1)!, first)).toBe(0);
    expect(run.skippedMeters).toBe(0);
    expect(lineMeters(run.points)).toBeCloseTo(lineMeters(LOOP) + 30, 0);
    expect(first.ele).toBeGreaterThan(1000);
    // Same direction as the file: north up the east side.
    expect(run.points[2]!.lat).toBeGreaterThan(first.lat);
    expect(orientTrack(LOOP, { reverse: true, near }).points[2]!.lat).toBeLessThan(first.lat);
  });

  it('joins a one-way track part-way and reports what that leaves out', () => {
    const run = orientTrack(ONE_WAY, { reverse: false, near: at(1000, 200) });
    expect(run.skippedMeters).toBeCloseTo(1000, 0);
    expect(lineMeters(run.points)).toBeCloseTo(2000, 0);
  });

  it('keeps a one-way track whole when its nearest point is its end', () => {
    const run = orientTrack(ONE_WAY, { reverse: false, near: at(3500, 0) });
    expect(run.points).toEqual(ONE_WAY);
  });
});

describe('planFromStart', () => {
  const home = at(3000, 1000);

  it('runs home -> loop -> home, with the file on its exact line', () => {
    const run = orientTrack(LOOP, { reverse: false, near: home });
    const plan = planFromStart(home, true, opts(run.points));
    const list = asWaypoints(plan.points);
    expect(dist(list[0]!, home)).toBe(0);
    expect(dist(list.at(-1)!, home)).toBe(0);
    expect(list[1]!.modeFromPrev).toBe('trail');
    expect(list.at(-1)!.modeFromPrev).toBe('trail');

    const res = getImmediateSegments(list, 'run', shared(plan));
    expect(res.statuses[0]).toBe('missing');
    expect(res.statuses.at(-1)).toBe('missing');
    const middle = res.segments.slice(1, -1);
    expect(res.statuses.slice(1, -1).every((s) => s === 'fresh')).toBe(true);
    expect(middle.reduce((sum, s) => sum + s!.distanceMeters, 0)).toBeCloseTo(lineMeters(LOOP) + 30, 0);
  });

  it('can stop at the end of the file', () => {
    const plan = planFromStart(home, false, opts(ONE_WAY));
    expect(dist(plan.points.at(-1)!, ONE_WAY.at(-1)!)).toBe(0);
  });

  it('straight gaps are drawn straight', () => {
    const plan = planFromStart(home, true, opts(ONE_WAY, { connector: 'straight' }));
    expect(plan.points[1]!.mode).toBe('manual');
    expect(plan.points.at(-1)!.mode).toBe('manual');
  });
});

describe('joining the active route', () => {
  // 4 km due east, 500 m south of the loop, with one routed leg.
  const A = wp('a', at(-1000, -500));
  const B = wp('b', at(3000, -500));
  const ROUTE = [A, B];

  it('before the start: the old first point becomes the end of the leg from the file', () => {
    const plan = planBeforeRoute(A, opts(ONE_WAY));
    expect(plan.beforeId).toBe('a');
    expect(plan.nextMode).toBe('trail');
    const list = insertPointsBefore(ROUTE, 'a', plan.points, plan.nextMode, () => 'x')!;
    expect(dist(list[0]!, ONE_WAY[0]!)).toBe(0);
    expect(dist(list[plan.points.length - 1]!, ONE_WAY.at(-1)!)).toBe(0);
    expect(list.slice(-2)).toEqual([A, B]);
    const res = getImmediateSegments(list, 'run', shared(plan));
    expect(res.statuses.slice(0, plan.points.length - 1).every((s) => s === 'fresh')).toBe(true);
  });

  it('after the end: appended', () => {
    const plan = planAfterRoute(B, opts(ONE_WAY));
    expect(plan.beforeId).toBeNull();
    expect(plan.points[0]!.mode).toBe('trail');
  });

  it('where they meet: leaves the route, runs the loop, comes back and carries on', () => {
    const spot = closestRouteSpot(ROUTE, [], LOOP)!;
    expect(spot.leg).toBe(0);
    // Both run parallel for 2 km: the earliest closest spot is taken.
    expect(dist(spot, at(0, -500))).toBeLessThan(120);
    const run = orientTrack(LOOP, { reverse: false, near: spot });
    const plan = planAtSpot(ROUTE, [], spot, opts(run.points))!;
    expect(plan.beforeId).toBe('b');
    expect(plan.points[0]).toMatchObject({ lng: spot.lng, lat: spot.lat, mode: 'trail' });
    expect(plan.points.at(-1)).toMatchObject({ lng: spot.lng, lat: spot.lat, mode: 'trail' });
  });

  it('reuses a route point beside the spot instead of doubling it', () => {
    const mid = wp('m', at(5, -500));
    const list = [A, mid, B];
    const spot = { lng: at(0, -500).lng, lat: at(0, -500).lat, leg: 0, coordIndex: 0, alongMeters: 1000 };
    const plan = planAtSpot(list, [], spot, opts(LOOP))!;
    expect(plan.beforeId).toBe('b');
    expect(dist(plan.points[0]!, mid)).toBeGreaterThan(20);
    expect(dist(plan.points.at(-1)!, mid)).toBe(0);
  });

  it('adds to the end when the closest spot is the route end', () => {
    const far = track([[3000, 0], [5000, 0]]);
    const spot = closestRouteSpot(ROUTE, [], far)!;
    const plan = planAtSpot(ROUTE, [], spot, opts(far))!;
    expect(plan.beforeId).toBeNull();
    expect(dist(plan.points.at(-1)!, far.at(-1)!)).toBe(0);
  });

  it('a one-way file is entered at its first point', () => {
    const spot = closestRouteSpot(ROUTE, [], track([[1500, 0], [1500, 900]]))!;
    expect(dist(spot, at(1500, -500))).toBeLessThan(1);
  });

  it('cutting an exact leg keeps its line on both sides', () => {
    const bent = track([[-1000, -500], [1000, -900], [3000, -500]]);
    const trace = toExactTrace(bent, { spacingMeters: 100_000, cornerAngleDegrees: 180 });
    expect(trace.legs).toHaveLength(1);
    const list = [A, { ...B, modeFromPrev: 'manual' as const }];
    const seg = { ...trace.legs[0]!, key: 'k', fromId: 'a', toId: 'b', mode: 'manual', sport: 'run', durationSeconds: 1, provider: 'manual', maneuvers: [] } satisfies RouteSegment;
    const file = track([[1000, 0], [1000, 900]]);
    const spot = closestRouteSpot(list, [seg], file)!;
    const plan = planAtSpot(list, [seg], spot, opts(file))!;
    const joined = insertPointsBefore(list, 'b', plan.points, plan.nextMode, () => 'x')!;
    const res = getImmediateSegments(joined, 'run', shared(plan));
    expect(res.statuses[0]).toBe('fresh');
    expect(res.statuses.at(-1)).toBe('fresh');
    expect(res.segments[0]!.distanceMeters + res.segments.at(-1)!.distanceMeters).toBeCloseTo(lineMeters(bent), 0);
  });
});

describe('seedConnectPlan', () => {
  it('protects every part of the plan and the keys already in use from pruning', () => {
    const plan = planFromStart(at(3000, 1000), true, opts(LOOP));
    const cacheSegments = vi.fn();
    seedConnectPlan(plan, { cacheSegments }, ['other']);
    expect(cacheSegments).toHaveBeenCalledTimes(1);
    expect(cacheSegments.mock.calls[0]![1]).toEqual(expect.arrayContaining(['other', ...plan.exact[0]!.contextKeys]));
  });
});
