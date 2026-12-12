import { beforeEach, describe, expect, it } from 'vitest';
import type { RouteMeta, RouteSegment } from '../types/route';
import { haversineMeters } from './geo';
import { generateGpxString, generateTcxString, type ExportPayload } from './gpx';
import {
  buildExactTraceRoute,
  detectFormat,
  importTrackFile,
  parseTrack,
  toExactTrace,
  toRemixWaypoints,
  type TrackPoint,
} from './routeImport';
import {
  buildLegKey,
  clearLocalSegmentCaches,
  commitLocalSegment,
  deserializeSegment,
  getImmediateSegments,
  serializeSegment,
} from './routing';

const META: RouteMeta = {
  title: 'Swan River <Loop> & Co',
  sport: 'run',
  defaultMode: 'trail',
  chaosMode: false,
  preferLaneways: false,
  preferRoads: false,
  routeLocked: false,
};

function seg(coords: [number, number, number][], key: string): RouteSegment {
  return {
    key,
    fromId: `${key}-a`,
    toId: `${key}-b`,
    mode: 'trail',
    sport: 'run',
    coords,
    distanceMeters: 0,
    ascentMeters: 0,
    descentMeters: 0,
    durationSeconds: 0,
    provider: 'manual',
    maneuvers: [{ lng: coords[0]![0], lat: coords[0]![1], instruction: 'Turn left', type: 1 }],
  };
}

/** Two legs sharing a junction point, as the app stores them. */
function exportFixture(): { payload: ExportPayload; expected: [number, number, number][] } {
  const a: [number, number, number][] = [];
  const b: [number, number, number][] = [];
  for (let i = 0; i <= 40; i++) a.push([115.86 + i * 0.0003, -31.95 + Math.sin(i / 5) * 0.0004, 10 + i * 0.37]);
  const junction = a[a.length - 1]!;
  b.push(junction);
  for (let i = 1; i <= 30; i++) b.push([junction[0] + i * 0.0002, junction[1] - i * 0.00025, 25 - i * 0.21]);
  const payload: ExportPayload = {
    meta: META,
    segments: [seg(a, 'one'), seg(b, 'two')],
    comments: [],
    includeTurnCues: true,
    includeCommentPins: false,
  };
  return { payload, expected: [...a, ...b.slice(1)] };
}

const enc = (s: string) => new TextEncoder().encode(s);

describe('detectFormat', () => {
  it('sniffs content before trusting the extension', () => {
    const { payload } = exportFixture();
    expect(detectFormat(enc(generateGpxString(payload)), 'mislabelled.tcx')).toBe('gpx');
    expect(detectFormat(enc(generateTcxString(payload)))).toBe('tcx');
    expect(detectFormat(enc('  \n<?xml version="1.0"?>\n<!-- x --><gpx/>'))).toBe('gpx');
    expect(detectFormat(enc('plain text'), 'route.GPX')).toBe('gpx');
    expect(detectFormat(enc('plain text'), 'route.kml')).toBeNull();
    expect(detectFormat(new Uint8Array(0))).toBeNull();
    expect(detectFormat(new ArrayBuffer(4), 'a.fit')).toBe('fit');
  });
});

describe('export -> import round trip with src/lib/gpx.ts', () => {
  it('GPX: recovers name, every track point and elevation (turn-cue wpts ignored)', () => {
    const { payload, expected } = exportFixture();
    const res = parseTrack(enc(generateGpxString(payload)), 'route.gpx');
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.track.name).toBe(META.title);
    expect(res.track.sport).toBe('run');
    expect(res.stats.sourceKind).toBe('track');
    expect(res.track.points).toHaveLength(expected.length);
    res.track.points.forEach((p, i) => {
      const e = expected[i]!;
      expect(haversineMeters(p.lng, p.lat, e[0], e[1])).toBeLessThan(0.1);
      expect(Math.abs((p.ele ?? NaN) - e[2])).toBeLessThanOrEqual(0.05 + 1e-9);
    });
  });

  it('TCX: recovers the course name and track points', () => {
    const { payload, expected } = exportFixture();
    const res = parseTrack(enc(generateTcxString({ ...payload, meta: { ...META, sport: 'bike' } })));
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.format).toBe('tcx');
    expect(res.track.name).toBe(META.title);
    expect(res.track.points).toHaveLength(expected.length);
    expect(res.track.points.every((p) => typeof p.time === 'number')).toBe(true);
    const last = res.track.points[res.track.points.length - 1]!;
    expect(haversineMeters(last.lng, last.lat, expected.at(-1)![0], expected.at(-1)![1])).toBeLessThan(0.1);
  });
});

function longTrack(): TrackPoint[] {
  const pts: TrackPoint[] = [];
  for (let i = 0; i < 6000; i++) {
    const t = i / 6000;
    pts.push({
      lng: 115.8 + t * 0.25 + Math.sin(t * 40) * 0.004,
      lat: -31.9 - t * 0.12 + Math.cos(t * 23) * 0.003,
      ele: 20 + 15 * Math.sin(t * 17),
    });
  }
  return pts;
}

describe('Exact Trace -> app manual segments', () => {
  beforeEach(() => clearLocalSegmentCaches());

  it('builds manual waypoints and segments keyed exactly as routing.ts expects', () => {
    const trace = toExactTrace(longTrack());
    let n = 0;
    const route = buildExactTraceRoute(trace, { sport: 'run', createId: () => `wp_${n++}` });
    expect(route.waypoints).toHaveLength(trace.anchors.length);
    expect(route.segments).toHaveLength(trace.legs.length);
    expect(route.waypoints.every((w) => w.modeFromPrev === 'manual')).toBe(true);
    route.segments.forEach((s, i) => {
      expect(s.key).toBe(buildLegKey(route.waypoints, i, 'run'));
      expect(s.fromId).toBe(route.waypoints[i]!.id);
      expect(s.toId).toBe(route.waypoints[i + 1]!.id);
      expect(s.mode).toBe('manual');
      expect(s.provider).toBe('manual');
      expect(s.elevationPending).toBeUndefined();
      expect(s.coords[0]).toEqual([route.waypoints[i]!.lng, route.waypoints[i]!.lat, s.coords[0]![2]]);
      expect(s.durationSeconds).toBeGreaterThan(0);
    });
    expect(new Set(route.contextKeys).size).toBe(route.contextKeys.length);
  });

  it('is served from the shared cache (no re-routing), including after a Liveblocks sync round trip', () => {
    const pts = longTrack();
    const trace = toExactTrace(pts);
    let n = 0;
    const route = buildExactTraceRoute(trace, { sport: 'bike', createId: () => `wp_${n++}` });

    // Without the cache the engine would have to (re)compute every leg as a straight line
    const cold = getImmediateSegments(route.waypoints, 'bike', {});
    expect(cold.statuses.every((s) => s === 'missing')).toBe(true);

    // What peers see: serialized through Liveblocks storage and decoded again
    const shared: Record<string, RouteSegment> = {};
    for (const s of route.segments) shared[s.key] = deserializeSegment(serializeSegment(s));
    const hot = getImmediateSegments(route.waypoints, 'bike', shared);
    expect(hot.allCached).toBe(true);
    expect(hot.statuses.every((s) => s === 'fresh')).toBe(true);
    expect(hot.expectedKeys).toEqual(route.contextKeys);

    // Geometry fidelity after polyline6 quantisation: every original point within 1 m
    const rebuilt = hot.segments.flatMap((s, i) => (i === 0 ? s!.coords : s!.coords.slice(1)));
    expect(rebuilt).toHaveLength(pts.length);
    let maxDev = 0;
    pts.forEach((p, i) => {
      const q = rebuilt[i]!;
      maxDev = Math.max(maxDev, haversineMeters(p.lng, p.lat, q[0], q[1]));
    });
    expect(maxDev).toBeLessThan(1);
    expect(trace.anchors.length).toBeLessThanOrEqual(60);
  });

  it('can seed the local LRU via commitLocalSegment', () => {
    const trace = toExactTrace(longTrack());
    let n = 0;
    const route = buildExactTraceRoute(trace, { sport: 'run', createId: () => `wp_${n++}` });
    route.segments.forEach((s, i) => commitLocalSegment(s, route.endpointKeys[i]!, route.contextKeys[i]));
    const imm = getImmediateSegments(route.waypoints, 'run');
    expect(imm.statuses.every((s) => s === 'fresh')).toBe(true);
    expect(imm.segments[0]).toBe(route.segments[0]);
  });
});

describe('end to end', () => {
  it('parses a GPX and produces both import modes', () => {
    const pts = longTrack();
    const xml = `<gpx version="1.1"><trk><name>E2E</name><trkseg>${pts
      .map((p) => `<trkpt lat="${p.lat.toFixed(7)}" lon="${p.lng.toFixed(7)}"><ele>${p.ele!.toFixed(1)}</ele></trkpt>`)
      .join('')}</trkseg></trk></gpx>`;
    const res = parseTrack(enc(xml), 'e2e.gpx');
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const remix = toRemixWaypoints(res.track.points);
    expect(remix.waypoints.length).toBeGreaterThanOrEqual(15);
    expect(remix.waypoints.length).toBeLessThanOrEqual(30);
    const exact = toExactTrace(res.track.points);
    expect(exact.anchors.length).toBeLessThanOrEqual(60);
  });

  it('importTrackFile falls back to in-thread parsing without Worker', async () => {
    const { payload } = exportFixture();
    const file = new File([generateGpxString(payload)], 'r.gpx');
    const res = await importTrackFile(file);
    expect(res.ok && res.track.points.length).toBe(71);
  });
});
