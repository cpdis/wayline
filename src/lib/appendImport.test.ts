import { describe, expect, it, vi } from 'vitest';
import type { RouteSegment, Waypoint } from '../types/route';
import type { AppendWaypointInput } from '../sync/RoomContext';
import { haversineMeters } from './geo';
import { getImmediateSegments } from './routing';
import { toExactTrace, type TrackPoint } from './routeImport';
import {
  commitExactAppend,
  connectorGapMeters,
  connectorMode,
  planExactAppend,
  planRemixAppend,
  reverseExactTrace,
  shouldOfferReverse,
  SNAP_GAP_METERS,
} from './appendImport';

/** Metres per degree of latitude (geo.ts haversine uses R = 6371000). */
const M_PER_DEG = (Math.PI / 180) * 6371000;
const northOf = (lat: number, meters: number) => lat + meters / M_PER_DEG;

/** A straight track due north from (115.84, lat0), one point every 20 m, rising 1 m per point. */
function northTrack(lat0: number, meters: number): TrackPoint[] {
  const pts: TrackPoint[] = [];
  for (let d = 0; d <= meters; d += 20) pts.push({ lng: 115.84, lat: northOf(lat0, d), ele: 10 + d / 20 });
  return pts;
}

let idCounter = 0;
const nextId = () => `id_${idCounter++}`;

/** Applies appendWaypoints the way every adapter does: new ids, in order, after the existing list. */
function applyAppend(existing: Waypoint[], points: AppendWaypointInput[]): Waypoint[] {
  return [...existing, ...points.map((p, i) => ({ id: `app_${i}`, lng: p.lng, lat: p.lat, modeFromPrev: p.mode }))];
}

const ROUTE_END = { lng: 115.84, lat: -31.95 };
const EXISTING: Waypoint[] = [
  { id: 'w0', lng: 115.83, lat: -31.95, modeFromPrev: 'trail' },
  { id: 'w1', lng: ROUTE_END.lng, lat: ROUTE_END.lat, modeFromPrev: 'trail' },
];

describe('reverse decision', () => {
  it('offers to reverse only when the file END is closer to the route end than its START', () => {
    const near = { lng: 115.84, lat: northOf(-31.95, 100) };
    const far = { lng: 115.84, lat: northOf(-31.95, 3000) };
    expect(shouldOfferReverse(ROUTE_END, far, near)).toBe(true);
    expect(shouldOfferReverse(ROUTE_END, near, far)).toBe(false);
    // A loop that starts and ends at the same spot: nothing to gain, so no offer.
    expect(shouldOfferReverse(ROUTE_END, near, near)).toBe(false);
  });

  it('measures the gap to the first imported point', () => {
    expect(connectorGapMeters(ROUTE_END, { lng: 115.84, lat: northOf(-31.95, 250) })).toBeCloseTo(250, 3);
  });
});

describe('connector mode', () => {
  it('routes the gap with the room default, never manual; straight is manual', () => {
    expect(connectorMode('route', 'direct')).toBe('direct');
    expect(connectorMode('route', 'manual')).toBe('trail');
    expect(connectorMode('straight', 'trail')).toBe('manual');
  });
});

describe('Remix append', () => {
  const keypoints = [0, 500, 1000, 1500].map((d) => ({ lng: 115.84, lat: northOf(-31.95, 400 + d) }));

  it('appends every keypoint in order; the first leg is the connector in the chosen mode', () => {
    const routed = planRemixAppend({
      routeEnd: ROUTE_END,
      keypoints,
      reverse: false,
      remixMode: 'trail',
      defaultMode: 'direct',
      connector: 'route',
    });
    expect(routed.connector).toBe('routed');
    expect(routed.gapMeters).toBeCloseTo(400, 3);
    expect(routed.points.map((p) => p.lat)).toEqual(keypoints.map((k) => k.lat));
    expect(routed.points.map((p) => p.mode)).toEqual(['direct', 'trail', 'trail', 'trail']);

    const straight = planRemixAppend({
      routeEnd: ROUTE_END,
      keypoints,
      reverse: false,
      remixMode: 'trail',
      defaultMode: 'direct',
      connector: 'straight',
    });
    expect(straight.connector).toBe('straight');
    expect(straight.points.map((p) => p.mode)).toEqual(['manual', 'trail', 'trail', 'trail']);
  });

  it('reversal flips the order before the gap is measured', () => {
    const plan = planRemixAppend({
      routeEnd: { lng: 115.84, lat: northOf(-31.95, 2000) },
      keypoints,
      reverse: true,
      remixMode: 'trail',
      defaultMode: 'trail',
      connector: 'route',
    });
    expect(plan.points.map((p) => p.lat)).toEqual([...keypoints].reverse().map((k) => k.lat));
    expect(plan.gapMeters).toBeCloseTo(100, 3);
  });

  it(`snaps without a connector under ${SNAP_GAP_METERS} m: the route end replaces the first keypoint`, () => {
    const close = [{ lng: 115.84, lat: northOf(-31.95, 12) }, ...keypoints.slice(1)];
    const plan = planRemixAppend({
      routeEnd: ROUTE_END,
      keypoints: close,
      reverse: false,
      remixMode: 'trail',
      defaultMode: 'direct',
      connector: 'straight',
    });
    expect(plan.connector).toBe('snapped');
    expect(plan.points).toHaveLength(3);
    expect(plan.points.every((p) => p.mode === 'trail')).toBe(true);
    expect(plan.points[0]!.lat).toBe(keypoints[1]!.lat);
  });
});

describe('Exact Trace append', () => {
  const lat0 = northOf(-31.95, 300);
  const trace = toExactTrace(northTrack(lat0, 4000));

  it('reverseExactTrace mirrors anchors, legs and climbing', () => {
    const r = reverseExactTrace(trace);
    expect(r.anchors).toEqual([...trace.anchors].reverse());
    expect(r.legs[0]!.coords[0]).toEqual(trace.legs[trace.legs.length - 1]!.coords.at(-1));
    expect(r.totalAscentMeters).toBe(trace.totalDescentMeters);
    expect(r.totalDescentMeters).toBe(trace.totalAscentMeters);
    expect(reverseExactTrace(r)).toEqual(trace);
  });

  it('caches the exact segments BEFORE appending, as one append call', () => {
    const plan = planExactAppend({
      routeEnd: ROUTE_END,
      trace,
      reverse: false,
      sport: 'run',
      defaultMode: 'trail',
      connector: 'route',
      createId: nextId,
    });
    const calls: string[] = [];
    const actions = {
      cacheSegments: vi.fn((_s: RouteSegment[], keys?: string[]) => {
        calls.push('cacheSegments');
        expect(keys).toContain('other_key');
      }),
      appendWaypoints: vi.fn(() => calls.push('appendWaypoints')),
    };
    commitExactAppend(actions, plan, ['other_key']);
    expect(calls).toEqual(['cacheSegments', 'appendWaypoints']);
    expect(actions.appendWaypoints).toHaveBeenCalledWith(plan.points);
  });

  it('routed connector: first anchor uses the default mode, the rest are manual and all hit the cache', () => {
    const plan = planExactAppend({
      routeEnd: ROUTE_END,
      trace,
      reverse: false,
      sport: 'run',
      defaultMode: 'direct',
      connector: 'route',
      createId: nextId,
    });
    expect(plan.connector).toBe('routed');
    expect(plan.gapMeters).toBeCloseTo(300, 3);
    expect(plan.points).toHaveLength(trace.anchors.length);
    expect(plan.points[0]!.mode).toBe('direct');
    expect(plan.points.slice(1).every((p) => p.mode === 'manual')).toBe(true);

    const shared = Object.fromEntries(plan.route.segments.map((s) => [s.key, s]));
    const joined = applyAppend(EXISTING, plan.points);
    const res = getImmediateSegments(joined, 'run', shared);
    // Leg 0 is the existing route, leg 1 the connector: both routed by the engine later.
    expect(res.statuses.slice(0, 2)).toEqual(['missing', 'missing']);
    expect(res.statuses.slice(2).every((s) => s === 'fresh')).toBe(true);
    const exactMeters = res.segments.slice(2).reduce((acc, s) => acc + (s?.distanceMeters ?? 0), 0);
    expect(exactMeters).toBeCloseTo(trace.totalDistanceMeters, 0);
  });

  it('straight connector: the connector leg is manual too', () => {
    const plan = planExactAppend({
      routeEnd: ROUTE_END,
      trace,
      reverse: false,
      sport: 'run',
      defaultMode: 'trail',
      connector: 'straight',
      createId: nextId,
    });
    expect(plan.connector).toBe('straight');
    expect(plan.points.every((p) => p.mode === 'manual')).toBe(true);
  });

  it('reversed: anchors run from the far end, and the gap is measured to the new start', () => {
    const routeEnd = { lng: 115.84, lat: northOf(lat0, 4100) };
    const plan = planExactAppend({
      routeEnd,
      trace,
      reverse: true,
      sport: 'run',
      defaultMode: 'trail',
      connector: 'route',
      createId: nextId,
    });
    expect(plan.gapMeters).toBeCloseTo(100, 0);
    expect(plan.points[0]!.lat).toBeCloseTo(trace.anchors.at(-1)!.lat, 9);
    expect(plan.points.at(-1)!.lat).toBeCloseTo(trace.anchors[0]!.lat, 9);
    const lats = plan.points.map((p) => p.lat);
    expect([...lats].sort((a, b) => b - a)).toEqual(lats);
  });

  it(`snaps under ${SNAP_GAP_METERS} m: no connector, the first exact leg starts at the route end`, () => {
    const routeEnd = { lng: 115.84, lat: northOf(lat0, -15) };
    const plan = planExactAppend({
      routeEnd,
      trace,
      reverse: false,
      sport: 'run',
      defaultMode: 'trail',
      connector: 'route',
      createId: nextId,
    });
    expect(plan.connector).toBe('snapped');
    expect(plan.points).toHaveLength(trace.anchors.length - 1);
    expect(plan.points.every((p) => p.mode === 'manual')).toBe(true);
    expect(plan.route.segments[0]!.coords[0]!.slice(0, 2)).toEqual([routeEnd.lng, routeEnd.lat]);

    const existing: Waypoint[] = [
      { id: 'a', lng: 115.84, lat: northOf(lat0, -500), modeFromPrev: 'trail' },
      { id: 'b', lng: routeEnd.lng, lat: routeEnd.lat, modeFromPrev: 'manual' },
    ];
    const shared = Object.fromEntries(plan.route.segments.map((s) => [s.key, s]));
    const res = getImmediateSegments(applyAppend(existing, plan.points), 'run', shared);
    expect(res.statuses.slice(1).every((s) => s === 'fresh')).toBe(true);
    const appended = res.segments.slice(1).reduce((acc, s) => acc + (s?.distanceMeters ?? 0), 0);
    // The file's length plus the 15 m the snap bridges.
    expect(appended).toBeCloseTo(trace.totalDistanceMeters + 15, 0);
    expect(
      haversineMeters(routeEnd.lng, routeEnd.lat, trace.anchors[0]!.lng, trace.anchors[0]!.lat)
    ).toBeCloseTo(15, 3);
  });
});
