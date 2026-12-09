import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RouteSegment, RoutingMode, Waypoint } from '../types/route';
import { haversineMeters } from './geo';
import { destinationPoint } from './loopGenerator';
import {
  DEFAULT_MAX_ROUTER_CALLS,
  LOOP_PREFERENCE_PLANS,
  LoopPlanError,
  clampLoopTarget,
  planLoops,
  retraceShare,
  type LoopRouter,
} from './loopPlanner';
import { RoutingError, buildLegKey, clearLocalSegmentCaches, getImmediateSegments, routeLoopWaypoints } from './routing';

const start = { lng: 115.8605, lat: -31.9505 };
const TARGET = 10000;

/** Heading of a loop from its start: towards the middle of its interior waypoints. */
function loopBearing(wps: readonly Waypoint[]): number {
  const s = wps[0]!;
  const mid = wps.slice(1, -1);
  const lng = mid.reduce((a, p) => a + p.lng, 0) / mid.length;
  const lat = mid.reduce((a, p) => a + p.lat, 0) / mid.length;
  const y = (lng - s.lng) * Math.cos((s.lat * Math.PI) / 180);
  const x = lat - s.lat;
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

function polygonMeters(wps: readonly Waypoint[]): number {
  let total = 0;
  for (let i = 1; i < wps.length; i++) {
    total += haversineMeters(wps[i - 1]!.lng, wps[i - 1]!.lat, wps[i]!.lng, wps[i]!.lat);
  }
  return total;
}

function seg(from: Waypoint, to: Waypoint, distance: number, ascent: number, coords?: [number, number][], mode: RoutingMode = 'trail'): RouteSegment {
  const line = coords ?? [
    [from.lng, from.lat],
    [to.lng, to.lat],
  ];
  return {
    key: `k:${from.id}->${to.id}`,
    fromId: from.id,
    toId: to.id,
    mode,
    sport: 'run',
    coords: line.map(([lng, lat]) => [lng, lat, 0]),
    distanceMeters: distance,
    ascentMeters: ascent,
    descentMeters: ascent,
    durationSeconds: distance / 3,
    provider: mode === 'manual' ? 'manual' : 'stadia-valhalla',
    maneuvers: [],
  };
}

/** Straight-line legs whose total routed length is `routedFor(polygon)`, split pro rata. */
function fakeRouter(
  routedFor: (polygon: number) => number,
  opts: { ascent?: (bearing: number) => number; fail?: (bearing: number) => Error | null } = {}
): LoopRouter & { calls: Array<{ bearing: number; prefs: unknown; mode: RoutingMode }> } {
  const calls: Array<{ bearing: number; prefs: unknown; mode: RoutingMode }> = [];
  const router = (async (wps, { mode, prefs, signal }) => {
    signal.throwIfAborted();
    const bearing = loopBearing(wps);
    calls.push({ bearing, prefs, mode });
    const err = opts.fail?.(bearing);
    if (err) throw err;
    const poly = polygonMeters(wps);
    const total = routedFor(poly);
    const ascent = opts.ascent?.(bearing) ?? 50;
    const out: RouteSegment[] = [];
    for (let i = 1; i < wps.length; i++) {
      const leg = haversineMeters(wps[i - 1]!.lng, wps[i - 1]!.lat, wps[i]!.lng, wps[i]!.lat);
      out.push(seg(wps[i - 1]!, wps[i]!, (leg / poly) * total, ascent / (wps.length - 1)));
    }
    return out;
  }) as LoopRouter & { calls: Array<{ bearing: number; prefs: unknown; mode: RoutingMode }> };
  router.calls = calls;
  return router;
}

const near = (bearing: number, target: number, within = 25) =>
  Math.abs(((bearing - target + 540) % 360) - 180) <= within;

describe('planLoops: tolerance and rescale', () => {
  it('linear detour: one rescale lands every loop within ±8%', async () => {
    const router = fakeRouter((p) => p * 1.6); // circuity 1.6 vs the assumed 1.3 → 23% long
    const res = await planLoops({ start, targetDistanceMeters: TARGET, preference: 'trails', sport: 'run', router });
    expect(res.loops).toHaveLength(3);
    expect(res.failures).toEqual([]);
    for (const loop of res.loops) {
      expect(loop.withinTolerance).toBe(true);
      expect(loop.rescaled).toBe(true);
      expect(Math.abs(loop.distanceMeters - TARGET) / TARGET).toBeLessThan(0.08);
      expect(loop.waypoints[0]).toMatchObject(start);
      expect(loop.waypoints[loop.waypoints.length - 1]).toMatchObject(start);
    }
    expect(res.routerCalls).toBe(6);
    expect(res.loops.map((l) => l.name)).toEqual([
      expect.stringMatching(/^North Trail Loop \d+\.\d km$/),
      expect.stringMatching(/^Southeast Trail Loop \d+\.\d km$/),
      expect.stringMatching(/^Southwest Trail Loop \d+\.\d km$/),
    ]);
  });

  it('no rescale when the first route is already within tolerance', async () => {
    const router = fakeRouter((p) => p * 1.32);
    const res = await planLoops({ start, targetDistanceMeters: TARGET, preference: 'trails', sport: 'run', router });
    expect(res.routerCalls).toBe(3);
    expect(res.loops.every((l) => l.withinTolerance && !l.rescaled)).toBe(true);
  });

  it('non-linear detour: keeps the closer result and flags it outside tolerance', async () => {
    const router = fakeRouter((p) => (p * p) / 5000); // 7.7 km polygon → 11.8 km; rescaled → ~8.5 km
    const res = await planLoops({ start, targetDistanceMeters: TARGET, preference: 'trails', sport: 'run', router });
    expect(res.loops).toHaveLength(3);
    for (const loop of res.loops) {
      expect(loop.rescaled).toBe(true);
      expect(loop.withinTolerance).toBe(false);
      expect(Math.abs(loop.distanceMeters - TARGET)).toBeLessThan(0.17 * TARGET);
    }
    expect(res.routerCalls).toBe(6); // exactly one rescale per candidate, never a second
  });

  it('names use the unit and never invent places', async () => {
    const router = fakeRouter((p) => p * 1.3);
    const res = await planLoops({
      start,
      targetDistanceMeters: 16093.44,
      preference: 'roads',
      sport: 'run',
      unit: 'mi',
      router,
    });
    expect(res.loops[0]!.name).toMatch(/^North Road Loop 10\.\d mi$/);
  });
});

describe('planLoops: failures', () => {
  it('a router that fails for one bearing: that loop moves once and succeeds', async () => {
    const router = fakeRouter((p) => p * 1.3, {
      fail: (b) => (near(b, 120) ? new RoutingError('unroutable', 'Valhalla HTTP 400', 400) : null),
    });
    const res = await planLoops({ start, targetDistanceMeters: TARGET, preference: 'trails', sport: 'run', router });
    expect(res.loops).toHaveLength(3);
    const moved = res.loops.find((l) => l.index === 1)!;
    expect(moved.rotated).toBe(true);
    expect(moved.bearingDegrees).toBe(180);
    expect(moved.name).toMatch(/^South /);
    expect(new Set(res.loops.map((l) => l.bearingDegrees)).size).toBe(3);
  });

  it('a sector that fails even after moving is dropped and reported, the rest are kept', async () => {
    const router = fakeRouter((p) => p * 1.3, {
      fail: (b) => (b > 100 && b < 200 ? new RoutingError('unroutable', 'Valhalla HTTP 400', 400) : null),
    });
    const res = await planLoops({ start, targetDistanceMeters: TARGET, preference: 'trails', sport: 'run', router });
    expect(res.loops.map((l) => l.index)).toEqual([0, 2]);
    expect(res.failures).toEqual([
      expect.objectContaining({ index: 1, bearingDegrees: 120, reason: 'unroutable' }),
    ]);
  });

  it('all fail: a clear error listing every candidate', async () => {
    const router = fakeRouter((p) => p, { fail: () => new RoutingError('unroutable', 'Valhalla HTTP 400', 400) });
    const err = await planLoops({ start, targetDistanceMeters: TARGET, preference: 'trails', sport: 'run', router }).catch(
      (e: unknown) => e
    );
    expect(err).toBeInstanceOf(LoopPlanError);
    expect((err as LoopPlanError).failures).toHaveLength(3);
    expect((err as LoopPlanError).message).toMatch(/No loop could be routed/);
    expect((err as LoopPlanError).routerCalls).toBe(6);
  });

  it('all fail with network errors: says the service did not answer', async () => {
    const router = fakeRouter((p) => p, { fail: () => new RoutingError('transient', 'Failed to fetch') });
    await expect(
      planLoops({ start, targetDistanceMeters: TARGET, preference: 'trails', sport: 'run', router })
    ).rejects.toThrow(/did not answer/);
  });

  it('abort mid-run rejects with AbortError and stops routing', async () => {
    const ac = new AbortController();
    let calls = 0;
    const router: LoopRouter = (wps, { signal }) => {
      calls++;
      if (calls === 2) ac.abort();
      return new Promise((resolve, reject) => {
        if (signal.aborted) return reject(new DOMException('aborted', 'AbortError'));
        signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
        setTimeout(() => {
          if (signal.aborted) return;
          resolve(fakeRouter((p) => p * 1.3)(wps, { mode: 'trail', prefs: LOOP_PREFERENCE_PLANS.trails.prefs, signal }));
        }, 5);
      });
    };
    const err = await planLoops({
      start,
      targetDistanceMeters: TARGET,
      preference: 'trails',
      sport: 'run',
      router,
      signal: ac.signal,
    }).catch((e: unknown) => e);
    expect((err as Error).name).toBe('AbortError');
    await new Promise((r) => setTimeout(r, 20));
    expect(calls).toBe(2);
  });

  it('an already-aborted signal makes no routing call', async () => {
    const ac = new AbortController();
    ac.abort();
    const router = fakeRouter((p) => p);
    await expect(
      planLoops({ start, targetDistanceMeters: TARGET, preference: 'trails', sport: 'run', router, signal: ac.signal })
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(router.calls).toHaveLength(0);
  });
});

describe('planLoops: call bounds and concurrency', () => {
  /** Worst case: every first bearing is degenerate (4× too long), every moved loop needs a rescale. */
  it.each([
    ['trails', 9],
    ['roads', 9],
    ['laneways', 9],
    ['hilly', 12],
    ['flat', 12],
  ] as const)('%s: worst case stays at %i router calls (≤ %s)', async (preference, bound) => {
    const plan = LOOP_PREFERENCE_PLANS[preference];
    const originals = new Set(
      Array.from({ length: plan.candidateCount }, (_, i) => Math.round((i * 360) / plan.candidateCount))
    );
    let inFlight = 0;
    let maxInFlight = 0;
    let calls = 0;
    const router: LoopRouter = async (wps) => {
      calls++;
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 2));
      inFlight--;
      const b = Math.round(loopBearing(wps));
      const isOriginal = [...originals].some((o) => near(b, o, 3));
      const poly = polygonMeters(wps);
      // Original bearings: wildly long (degenerate). Moved loops: 20% long, then fixed by the rescale.
      const total = isOriginal ? poly * 4 : poly * 1.56;
      return wps.slice(1).map((to, i) => {
        const from = wps[i]!;
        const leg = haversineMeters(from.lng, from.lat, to.lng, to.lat);
        return seg(from, to, (leg / poly) * total, 5);
      });
    };
    const res = await planLoops({ start, targetDistanceMeters: TARGET, preference, sport: 'run', router });
    expect(calls).toBe(bound);
    expect(res.routerCalls).toBe(bound);
    expect(bound).toBeLessThanOrEqual(DEFAULT_MAX_ROUTER_CALLS);
    expect(maxInFlight).toBeLessThanOrEqual(2);
    expect(res.loops).toHaveLength(3);
    expect(res.loops.every((l) => l.rotated && l.rescaled && l.withinTolerance)).toBe(true);
  });

  it('a lower maxRouterCalls is a hard cap', async () => {
    const router = fakeRouter((p) => p * 4); // always degenerate
    const res = await planLoops({
      start,
      targetDistanceMeters: TARGET,
      preference: 'trails',
      sport: 'run',
      router,
      maxRouterCalls: 4,
    }).catch((e: unknown) => e as LoopPlanError);
    expect(router.calls.length).toBe(4);
    expect(res).toBeInstanceOf(LoopPlanError);
  });
});

describe('degenerate results', () => {
  it('retraceShare: ~1 for an out-and-back, ~0 for a clean loop', () => {
    const a: [number, number] = [start.lng, start.lat];
    const far = destinationPoint(start, 90, 4000);
    const outAndBack: [number, number][] = [];
    for (let i = 0; i <= 40; i++) outAndBack.push([a[0] + ((far.lng - a[0]) * i) / 40, a[1]]);
    for (let i = 39; i >= 0; i--) outAndBack.push([a[0] + ((far.lng - a[0]) * i) / 40, a[1]]);
    expect(retraceShare(outAndBack)).toBeGreaterThan(0.9);

    const p1 = destinationPoint(start, 60, 3000);
    const p2 = destinationPoint(start, 120, 3000);
    const loop: [number, number][] = [a, [p1.lng, p1.lat], [p2.lng, p2.lat], a];
    expect(retraceShare(loop)).toBeLessThan(0.05);
  });

  it('an out-and-back collapse moves the loop once, then succeeds', async () => {
    const calls: number[] = [];
    const router: LoopRouter = async (wps) => {
      const b = loopBearing(wps);
      calls.push(Math.round(b));
      const poly = polygonMeters(wps);
      if (near(b, 0, 5)) {
        // Valhalla snapped every waypoint onto one dead-end road: out along it and straight back.
        const far = destinationPoint(start, 0, poly / 2.6);
        const line: [number, number][] = [];
        for (let i = 0; i <= 30; i++) line.push([start.lng, start.lat + ((far.lat - start.lat) * i) / 30]);
        for (let i = 29; i >= 0; i--) line.push([start.lng, start.lat + ((far.lat - start.lat) * i) / 30]);
        const per = (poly * 1.3) / (wps.length - 1);
        return wps.slice(1).map((to, i) => seg(wps[i]!, to, per, 0, i === 0 ? line : [[to.lng, to.lat], [to.lng, to.lat]]));
      }
      return wps.slice(1).map((to, i) => seg(wps[i]!, to, (poly * 1.3) / (wps.length - 1), 0));
    };
    const res = await planLoops({ start, targetDistanceMeters: TARGET, preference: 'trails', sport: 'run', router });
    const first = res.loops.find((l) => l.index === 0)!;
    expect(first.rotated).toBe(true);
    expect(first.bearingDegrees).toBe(60);
    expect(first.retraceShare).toBeLessThan(0.5);
    expect(calls.filter((b) => near(b, 0, 5))).toHaveLength(1);
  });

  it('a straight-line fallback leg counts as degenerate', async () => {
    const router: LoopRouter = async (wps) => {
      const poly = polygonMeters(wps);
      const manual = near(loopBearing(wps), 240, 5);
      return wps.slice(1).map((to, i) => seg(wps[i]!, to, (poly * 1.3) / (wps.length - 1), 0, undefined, manual && i === 1 ? 'manual' : 'trail'));
    };
    const res = await planLoops({ start, targetDistanceMeters: TARGET, preference: 'trails', sport: 'run', router });
    expect(res.loops.find((l) => l.index === 2)).toMatchObject({ rotated: true, bearingDegrees: 300 });
  });
});

describe('preference mapping', () => {
  it('maps each preference onto real routing levers', () => {
    const table = Object.fromEntries(
      Object.entries(LOOP_PREFERENCE_PLANS).map(([k, p]) => [
        k,
        { mode: p.mode, ...p.prefs, candidates: p.candidateCount, rank: p.rank, bestEffort: p.bestEffort, kind: p.kind },
      ])
    );
    expect(table).toEqual({
      trails: { mode: 'trail', preferLaneways: false, preferRoads: false, preferHills: false, candidates: 3, rank: 'none', bestEffort: false, kind: 'Trail Loop' },
      roads: { mode: 'trail', preferLaneways: false, preferRoads: true, preferHills: false, candidates: 3, rank: 'none', bestEffort: false, kind: 'Road Loop' },
      laneways: { mode: 'trail', preferLaneways: true, preferRoads: false, preferHills: false, candidates: 3, rank: 'none', bestEffort: false, kind: 'Laneway Loop' },
      hilly: { mode: 'trail', preferLaneways: false, preferRoads: false, preferHills: true, candidates: 4, rank: 'highest-ascent', bestEffort: true, kind: 'Hilly Loop' },
      flat: { mode: 'trail', preferLaneways: false, preferRoads: false, preferHills: false, candidates: 4, rank: 'lowest-ascent', bestEffort: true, kind: 'Flat Loop' },
    });
  });

  it('passes the mapped mode and prefs to the router', async () => {
    const router = fakeRouter((p) => p * 1.3);
    await planLoops({ start, targetDistanceMeters: TARGET, preference: 'laneways', sport: 'run', router });
    expect(router.calls.every((c) => c.mode === 'trail')).toBe(true);
    expect(router.calls[0]!.prefs).toEqual({ preferLaneways: true, preferRoads: false, preferHills: false });
  });

  it('Flat keeps the 3 loops with the least climbing; Hilly the 3 with the most', async () => {
    // Bearings 0/90/180/270 get ascents 40/10/90/20.
    const ascent = (b: number) => (near(b, 0) ? 40 : near(b, 90) ? 10 : near(b, 180) ? 90 : 20);
    const flat = await planLoops({
      start,
      targetDistanceMeters: TARGET,
      preference: 'flat',
      sport: 'run',
      router: fakeRouter((p) => p * 1.3, { ascent }),
    });
    expect(flat.loops.map((l) => Math.round(l.ascentMeters))).toEqual([10, 20, 40]);
    expect(flat.loops[0]!.name).toMatch(/^East Flat Loop/);
    const hilly = await planLoops({
      start,
      targetDistanceMeters: TARGET,
      preference: 'hilly',
      sport: 'run',
      router: fakeRouter((p) => p * 1.3, { ascent }),
    });
    expect(hilly.loops.map((l) => Math.round(l.ascentMeters))).toEqual([90, 40, 20]);
  });

  it('clamps targets to per-sport bounds', () => {
    expect(clampLoopTarget(200, 'run')).toBe(1000);
    expect(clampLoopTarget(90000, 'run')).toBe(60000);
    expect(clampLoopTarget(1000, 'bike')).toBe(5000);
    expect(clampLoopTarget(500000, 'bike')).toBe(200000);
  });
});

describe('routeLoopWaypoints (real routing module, fetch faked)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    clearLocalSegmentCaches();
  });

  const wps: Waypoint[] = [
    { id: 'a', lng: 115.86, lat: -31.95, modeFromPrev: 'trail' },
    { id: 'b', lng: 115.87, lat: -31.94, modeFromPrev: 'trail' },
    { id: 'c', lng: 115.88, lat: -31.95, modeFromPrev: 'trail' },
    { id: 'd', lng: 115.86, lat: -31.95, modeFromPrev: 'trail' },
  ];

  function encode6(points: [number, number][]): string {
    let out = '';
    let pLat = 0;
    let pLng = 0;
    const enc = (v: number) => {
      let n = v < 0 ? ~(v << 1) : v << 1;
      while (n >= 0x20) {
        out += String.fromCharCode((0x20 | (n & 0x1f)) + 63);
        n >>= 5;
      }
      out += String.fromCharCode(n + 63);
    };
    for (const [lng, lat] of points) {
      const la = Math.round(lat * 1e6);
      const ln = Math.round(lng * 1e6);
      enc(la - pLat);
      enc(ln - pLng);
      pLat = la;
      pLng = ln;
    }
    return out;
  }

  function valhallaResponse(points: Waypoint[], drift = 0) {
    return {
      trip: {
        legs: points.slice(1).map((to, i) => {
          const from = points[i]!;
          return {
            shape: encode6([
              [from.lng + drift, from.lat],
              [(from.lng + to.lng) / 2, (from.lat + to.lat) / 2],
              [to.lng + drift, to.lat],
            ]),
            summary: { length: 1.5, time: 600 },
            elevation: [10, 20, 15],
            elevation_interval: 30,
            maneuvers: [],
          };
        }),
      },
    };
  }

  it('makes exactly one request and caches under the route engine keys', async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response(JSON.stringify(valhallaResponse(wps)), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const prefs = { preferLaneways: false, preferRoads: true, preferHills: false };
    const res = await routeLoopWaypoints(wps, 'run', { liveblocksPublicKey: '', mapboxToken: '', stadiaApiKey: '' }, { prefs });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]![0]).toBe('/api/route');
    expect(res.segments.map((s) => s.key)).toEqual(wps.slice(1).map((_, i) => buildLegKey(wps, i, 'run', prefs)));
    expect(res.segments.reduce((a, s) => a + s.distanceMeters, 0)).toBe(4500);
    // The same coordinates under fresh ids (as createVariant clones them) are already cached.
    const cloned = wps.map((w, i) => ({ ...w, id: `clone${i}` }));
    expect(getImmediateSegments(cloned, 'run', undefined, prefs).allCached).toBe(true);
    expect(getImmediateSegments(cloned, 'run', undefined, {}).allCached).toBe(false);
  });

  it('an over-snapped leg throws unroutable without falling back to more requests', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(valhallaResponse(wps, 0.01)), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(
      routeLoopWaypoints(wps, 'run', { liveblocksPublicKey: '', mapboxToken: '', stadiaApiKey: '' })
    ).rejects.toMatchObject({ kind: 'unroutable' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('a Valhalla 400 is unroutable after one request', async () => {
    const fetchMock = vi.fn(async () => new Response('{"error":"No path"}', { status: 400 }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(
      routeLoopWaypoints(wps, 'run', { liveblocksPublicKey: '', mapboxToken: '', stadiaApiKey: '' })
    ).rejects.toMatchObject({ kind: 'unroutable' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
