import { describe, expect, it } from 'vitest';
import { computeElevationGainLoss, haversineMeters } from '../geo';
import { toExactTrace, toRemixWaypoints } from './simplify';
import type { TrackPoint } from './types';

const LAT0 = -31.95;
const LNG0 = 115.86;
const M_PER_DEG_LAT = 111_195;
const mPerDegLng = M_PER_DEG_LAT * Math.cos((LAT0 * Math.PI) / 180);

/** Builds a track from a list of (east, north) metre vertices, sampled every `step` m. */
function pathFromVertices(vertices: [number, number][], step = 10, ele?: (d: number) => number): TrackPoint[] {
  const out: TrackPoint[] = [];
  let d = 0;
  for (let v = 0; v < vertices.length - 1; v++) {
    const [x0, y0] = vertices[v] as [number, number];
    const [x1, y1] = vertices[v + 1] as [number, number];
    const len = Math.hypot(x1 - x0, y1 - y0);
    const steps = Math.max(1, Math.round(len / step));
    for (let s = v === 0 ? 0 : 1; s <= steps; s++) {
      const t = s / steps;
      const x = x0 + (x1 - x0) * t;
      const y = y0 + (y1 - y0) * t;
      const p: TrackPoint = { lng: LNG0 + x / mPerDegLng, lat: LAT0 + y / M_PER_DEG_LAT };
      if (ele) p.ele = ele(d + len * t);
      out.push(p);
    }
    d += len;
  }
  return out;
}

/** A wiggly ~`km` km route with GPS-like jitter. */
function wigglyTrack(km: number, seed = 1): TrackPoint[] {
  let s = seed;
  const rnd = () => {
    s = (s * 16807) % 2147483647;
    return s / 2147483647 - 0.5;
  };
  const verts: [number, number][] = [[0, 0]];
  let x = 0;
  let y = 0;
  let heading = 0;
  for (let d = 0; d < km * 1000; d += 100) {
    heading += rnd() * 0.9;
    x += Math.cos(heading) * 100;
    y += Math.sin(heading) * 100;
    verts.push([x + rnd() * 3, y + rnd() * 3]);
  }
  return pathFromVertices(verts, 8, (d) => 50 + 30 * Math.sin(d / 900));
}

function alongTrack(points: TrackPoint[]): number[] {
  const cum = [0];
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1] as TrackPoint;
    const b = points[i] as TrackPoint;
    cum.push((cum[i - 1] as number) + haversineMeters(a.lng, a.lat, b.lng, b.lat));
  }
  return cum;
}

function nearestIndex(points: TrackPoint[], q: { lng: number; lat: number }): number {
  let best = 0;
  let bestD = Infinity;
  points.forEach((p, i) => {
    const d = haversineMeters(p.lng, p.lat, q.lng, q.lat);
    if (d < bestD) {
      bestD = d;
      best = i;
    }
  });
  return best;
}

/** Distance in metres from p to the polyline (local planar approximation). */
function distToPolyline(p: { lng: number; lat: number }, line: [number, number][]): number {
  let best = Infinity;
  const px = p.lng * mPerDegLng;
  const py = p.lat * M_PER_DEG_LAT;
  for (let i = 0; i < line.length - 1; i++) {
    const [ax0, ay0] = line[i] as [number, number];
    const [bx0, by0] = line[i + 1] as [number, number];
    const ax = ax0 * mPerDegLng;
    const ay = ay0 * M_PER_DEG_LAT;
    const dx = bx0 * mPerDegLng - ax;
    const dy = by0 * M_PER_DEG_LAT - ay;
    const l2 = dx * dx + dy * dy;
    const t = l2 > 0 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / l2)) : 0;
    best = Math.min(best, Math.hypot(px - ax - t * dx, py - ay - t * dy));
  }
  return best;
}

describe('toRemixWaypoints', () => {
  it('returns 15-30 keypoints for a long wiggly route, including start and end', () => {
    for (const km of [12, 25, 60]) {
      const pts = wigglyTrack(km, km);
      const r = toRemixWaypoints(pts);
      expect(r.waypoints.length).toBeGreaterThanOrEqual(15);
      expect(r.waypoints.length).toBeLessThanOrEqual(30);
      expect(r.waypoints[0]).toEqual({ lng: pts[0]?.lng, lat: pts[0]?.lat });
      const last = pts[pts.length - 1] as TrackPoint;
      expect(r.waypoints[r.waypoints.length - 1]).toEqual({ lng: last.lng, lat: last.lat });
      expect(r.totalDistanceMeters).toBeGreaterThan(km * 900);
    }
  });

  it('keeps keypoints in track order', () => {
    const pts = wigglyTrack(20, 3);
    const idx = toRemixWaypoints(pts).waypoints.map((w) => nearestIndex(pts, w));
    expect([...idx].sort((a, b) => a - b)).toEqual(idx);
  });

  it('anchors long straight stretches (max-gap rule)', () => {
    const pts = pathFromVertices([
      [0, 0],
      [30_000, 0],
    ]);
    const r = toRemixWaypoints(pts);
    const cum = alongTrack(pts);
    const ds = r.waypoints.map((w) => cum[nearestIndex(pts, w)] as number);
    const gaps = ds.slice(1).map((d, i) => d - (ds[i] as number));
    const effectiveGap = Math.max(2000, (2.2 * 30_000) / 29);
    expect(Math.max(...gaps)).toBeLessThanOrEqual(effectiveGap + 1);
    expect(r.waypoints.length).toBeGreaterThanOrEqual(15);
    expect(r.waypoints.length).toBeLessThanOrEqual(30);
  });

  it('respects a custom max gap and count bounds', () => {
    const pts = pathFromVertices([
      [0, 0],
      [10_000, 0],
    ]);
    const r = toRemixWaypoints(pts, { minCount: 2, maxCount: 30, maxGapMeters: 800 });
    const cum = alongTrack(pts);
    const ds = r.waypoints.map((w) => cum[nearestIndex(pts, w)] as number);
    const gaps = ds.slice(1).map((d, i) => d - (ds[i] as number));
    expect(Math.max(...gaps)).toBeLessThanOrEqual(801);
    expect(r.waypoints.length).toBeLessThanOrEqual(30);
    // With no max-gap pressure a straight line needs only its endpoints
    expect(toRemixWaypoints(pts, { minCount: 2, maxGapMeters: 1e9 }).waypoints).toHaveLength(2);
  });

  it('places a keypoint at a sharp corner', () => {
    const pts = pathFromVertices([
      [0, 0],
      [3000, 0],
      [3000, 3000],
    ]);
    const r = toRemixWaypoints(pts, { minCount: 3, maxCount: 5, maxGapMeters: 100_000 });
    const corner = { lng: LNG0 + 3000 / mPerDegLng, lat: LAT0 };
    const nearest = Math.min(...r.waypoints.map((w) => haversineMeters(w.lng, w.lat, corner.lng, corner.lat)));
    expect(nearest).toBeLessThan(15);
  });

  it('uses few keypoints on short tracks', () => {
    const pts = pathFromVertices([
      [0, 0],
      [300, 0],
    ]);
    const r = toRemixWaypoints(pts);
    expect(r.waypoints.length).toBeGreaterThanOrEqual(2);
    expect(r.waypoints.length).toBeLessThanOrEqual(5);
  });

  it('builds a faithful, bounded ghost overlay', () => {
    const pts = wigglyTrack(30, 9);
    const r = toRemixWaypoints(pts);
    expect(r.ghost.length).toBeLessThanOrEqual(4000);
    expect(r.ghost.length).toBeLessThan(pts.length);
    expect(r.ghost[0]).toEqual([pts[0]?.lng, pts[0]?.lat]);
    for (let i = 0; i < pts.length; i += 37) {
      expect(distToPolyline(pts[i] as TrackPoint, r.ghost)).toBeLessThan(4.5);
    }
  });

  it('handles empty, single-point and duplicate-only input', () => {
    expect(toRemixWaypoints([]).waypoints).toEqual([]);
    expect(toRemixWaypoints([{ lng: 1, lat: 2 }]).waypoints).toEqual([{ lng: 1, lat: 2 }]);
    const dup = toRemixWaypoints([
      { lng: 1, lat: 2 },
      { lng: 1, lat: 2 },
    ]);
    expect(dup.waypoints).toHaveLength(1);
  });
});

describe('toExactTrace', () => {
  it('keeps the exact geometry between a small number of anchors', () => {
    const pts = wigglyTrack(40, 5);
    const trace = toExactTrace(pts);
    expect(trace.anchors.length).toBeGreaterThanOrEqual(20);
    expect(trace.anchors.length).toBeLessThanOrEqual(60);
    expect(trace.legs).toHaveLength(trace.anchors.length - 1);
    expect(trace.hasElevation).toBe(true);

    // Reassemble the legs and compare point-by-point with the original (max deviation 0 m)
    const rebuilt: [number, number, number][] = [];
    trace.legs.forEach((leg, k) => {
      expect(leg.coords[0]?.[0]).toBe(trace.anchors[k]?.lng);
      expect(leg.coords[0]?.[1]).toBe(trace.anchors[k]?.lat);
      const end = leg.coords[leg.coords.length - 1];
      expect(end?.[0]).toBe(trace.anchors[k + 1]?.lng);
      rebuilt.push(...(k === 0 ? leg.coords : leg.coords.slice(1)));
    });
    expect(rebuilt).toHaveLength(pts.length);
    let maxDev = 0;
    pts.forEach((p, i) => {
      const q = rebuilt[i] as [number, number, number];
      maxDev = Math.max(maxDev, haversineMeters(p.lng, p.lat, q[0], q[1]));
      expect(Math.abs((p.ele ?? 0) - q[2])).toBeLessThanOrEqual(0.05 + 1e-9);
    });
    expect(maxDev).toBeLessThan(1);
  });

  it('computes leg distance, ascent and descent consistently with the app', () => {
    const pts = wigglyTrack(15, 11);
    const trace = toExactTrace(pts);
    const cum = alongTrack(pts);
    const sum = trace.legs.reduce((a, l) => a + l.distanceMeters, 0);
    expect(sum).toBeCloseTo(cum[cum.length - 1] as number, 3);
    expect(trace.totalDistanceMeters).toBeCloseTo(sum, 3);
    for (const leg of trace.legs) {
      const { ascent, descent } = computeElevationGainLoss(leg.coords);
      expect(leg.ascentMeters).toBe(ascent);
      expect(leg.descentMeters).toBe(descent);
    }
    expect(trace.totalAscentMeters).toBeGreaterThan(0);
  });

  it('spaces anchors roughly every 1-2 km on smooth stretches', () => {
    const pts = pathFromVertices([
      [0, 0],
      [20_000, 0],
    ]);
    const trace = toExactTrace(pts);
    for (const leg of trace.legs) {
      expect(leg.distanceMeters).toBeGreaterThan(900);
      expect(leg.distanceMeters).toBeLessThanOrEqual(2000);
    }
  });

  it('adds anchors at sharp corners', () => {
    // 600 m square: every corner should become an anchor even though spacing is 1.5 km
    const pts = pathFromVertices([
      [0, 0],
      [600, 0],
      [600, 600],
      [0, 600],
      [0, 5],
    ]);
    const trace = toExactTrace(pts);
    for (const [x, y] of [
      [600, 0],
      [600, 600],
      [0, 600],
    ] as const) {
      const c = { lng: LNG0 + x / mPerDegLng, lat: LAT0 + y / M_PER_DEG_LAT };
      const d = Math.min(...trace.anchors.map((a) => haversineMeters(a.lng, a.lat, c.lng, c.lat)));
      expect(d).toBeLessThan(12);
    }
  });

  it('caps anchors for long, twisty tracks', () => {
    const verts: [number, number][] = [];
    for (let i = 0; i <= 1000; i++) verts.push([i * 300, i % 2 === 0 ? 0 : 250]);
    const pts = pathFromVertices(verts, 25);
    const trace = toExactTrace(pts);
    expect(trace.anchors.length).toBeLessThanOrEqual(60);
    expect(trace.anchors.length).toBeGreaterThan(30);
    const custom = toExactTrace(pts, { maxAnchors: 10 });
    expect(custom.anchors.length).toBeLessThanOrEqual(10);
    const total = custom.legs.reduce((a, l) => a + l.coords.length - 1, 0) + 1;
    expect(total).toBe(pts.length);
  });

  it('keeps leg endpoint pairs unique on multi-lap courses', () => {
    const lap: [number, number][] = [
      [0, 0],
      [1000, 0],
      [1000, 1000],
      [0, 1000],
      [0, 0],
    ];
    const verts = [...lap, ...lap.slice(1), ...lap.slice(1)];
    const pts = pathFromVertices(verts, 10);
    const trace = toExactTrace(pts);
    const fmt = (a: { lng: number; lat: number }) => `${a.lng.toFixed(5)},${a.lat.toFixed(5)}`;
    const keys = trace.legs.map((_, k) => `${fmt(trace.anchors[k]!)}->${fmt(trace.anchors[k + 1]!)}`);
    expect(new Set(keys).size).toBe(keys.length);
    for (let k = 0; k < trace.anchors.length - 1; k++) {
      expect(fmt(trace.anchors[k]!)).not.toBe(fmt(trace.anchors[k + 1]!));
    }
  });

  it('splits a short loop so no leg starts and ends at the same spot', () => {
    const pts = pathFromVertices([
      [0, 0],
      [200, 0],
      [200, 200],
      [0, 0],
    ]);
    const trace = toExactTrace(pts);
    expect(trace.anchors.length).toBeGreaterThanOrEqual(3);
  });

  it('interpolates missing elevations and flags files without any', () => {
    const pts = pathFromVertices([
      [0, 0],
      [100, 0],
    ]);
    const none = toExactTrace(pts);
    expect(none.hasElevation).toBe(false);
    expect(none.legs[0]?.coords.every((c) => c[2] === 0)).toBe(true);

    const partial = pts.map((p, i) => (i === 0 ? { ...p, ele: 10 } : i === pts.length - 1 ? { ...p, ele: 20 } : p));
    const t = toExactTrace(partial);
    expect(t.hasElevation).toBe(true);
    const mid = t.legs.flatMap((l) => l.coords)[Math.floor(pts.length / 2)];
    expect(mid?.[2]).toBeGreaterThan(14);
    expect(mid?.[2]).toBeLessThan(16);
  });

  it('handles degenerate input', () => {
    expect(toExactTrace([]).legs).toEqual([]);
    expect(toExactTrace([{ lng: 1, lat: 1 }]).anchors).toEqual([{ lng: 1, lat: 1 }]);
  });
});
