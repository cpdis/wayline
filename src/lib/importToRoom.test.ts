import { describe, expect, it, vi } from 'vitest';
import type { RouteSegment, Waypoint } from '../types/route';
import { getImmediateSegments } from './routing';
import { parseTrack, toExactTrace, toRemixWaypoints } from './routeImport';
import {
  buildExactImport,
  buildRemixWaypoints,
  commitImportedWaypoints,
  fillMissingElevation,
  importVariantName,
  remixRoutingMode,
  seedExactSegments,
} from './importToRoom';

/** ~6 km wiggly GPX track near Perth, one point every ~20 m, optional elevation. */
function gpxFixture(withEle: boolean): string {
  const pts: string[] = [];
  for (let i = 0; i <= 300; i++) {
    const lat = -31.95 + i * 0.00018;
    const lng = 115.84 + Math.sin(i / 15) * 0.002;
    const ele = withEle ? `<ele>${(20 + 10 * Math.sin(i / 40)).toFixed(1)}</ele>` : '';
    pts.push(`<trkpt lat="${lat.toFixed(6)}" lon="${lng.toFixed(6)}">${ele}</trkpt>`);
  }
  return `<?xml version="1.0"?><gpx version="1.1" creator="test" xmlns="http://www.topografix.com/GPX/1/1"><trk><name>Kings Park Wiggle</name><type>running</type><trkseg>${pts.join('')}</trkseg></trk></gpx>`;
}

function parseFixture(withEle = true) {
  const res = parseTrack(new TextEncoder().encode(gpxFixture(withEle)), 'wiggle.gpx');
  if (!res.ok) throw new Error(res.error.message);
  return res;
}

/** Mimics the adapters: createVariant clones waypoints with fresh ids. */
function fakeActions() {
  const calls: string[] = [];
  const shared: Record<string, RouteSegment> = {};
  let variantWaypoints: Waypoint[] = [];
  let main: Waypoint[] = [];
  return {
    calls,
    shared,
    get variantWaypoints() {
      return variantWaypoints;
    },
    get main() {
      return main;
    },
    cacheSegments: vi.fn((segments: RouteSegment[], activeKeys?: string[]) => {
      calls.push(`cacheSegments`);
      expect(activeKeys).toBeDefined();
      for (const s of segments) if (!shared[s.key]) shared[s.key] = s;
    }),
    createVariant: vi.fn((from?: Waypoint[]) => {
      calls.push('createVariant');
      variantWaypoints = (from ?? []).map((w, i) => ({ ...w, id: `clone_${i}` }));
      return 'var_1';
    }),
    adoptVariantAsMain: vi.fn(() => {
      calls.push('adoptVariantAsMain');
      main = variantWaypoints.map((w, i) => ({ ...w, id: `main_${i}` }));
    }),
  };
}

describe('Exact Trace import into a room', () => {
  it('caches segments before writing waypoints, and every leg is a fresh cache hit after cloning', () => {
    const res = parseFixture(true);
    const trace = toExactTrace(res.track.points);
    const route = buildExactImport(trace, 'run');
    const actions = fakeActions();

    seedExactSegments(route, actions, ['other_variant_key']);
    commitImportedWaypoints(actions, route.waypoints, 'Wiggle', false);

    expect(actions.calls).toEqual(['cacheSegments', 'createVariant']);
    expect(actions.cacheSegments.mock.calls[0]?.[1]).toContain('other_variant_key');
    expect(route.waypoints.every((w) => w.modeFromPrev === 'manual')).toBe(true);
    expect(route.waypoints.length).toBeLessThanOrEqual(60);

    // Keys depend on coordinates, not ids: the cloned variant still hits every leg.
    const imm = getImmediateSegments(actions.variantWaypoints, 'run', actions.shared);
    expect(imm.statuses.every((s) => s === 'fresh')).toBe(true);
    const total = imm.segments.reduce((acc, s) => acc + (s?.distanceMeters ?? 0), 0);
    expect(Math.abs(total - trace.totalDistanceMeters) / trace.totalDistanceMeters).toBeLessThan(0.01);
  });

  it('an empty room gets the import as Main via createVariant + adoptVariantAsMain', () => {
    const res = parseFixture(true);
    const route = buildExactImport(toExactTrace(res.track.points), 'run');
    const actions = fakeActions();
    const active = commitImportedWaypoints(actions, route.waypoints, 'Wiggle', true);
    expect(active).toBe('main');
    expect(actions.calls).toEqual(['createVariant', 'adoptVariantAsMain']);
    expect(actions.main).toHaveLength(route.waypoints.length);
  });

  it('keeps the trace flat when the elevation lookup fails (no throw)', async () => {
    const res = parseFixture(false);
    const trace = toExactTrace(res.track.points);
    expect(trace.hasElevation).toBe(false);
    const fetchMock = vi.fn(async () => {
      throw new TypeError('Failed to fetch');
    });
    vi.stubGlobal('fetch', fetchMock);
    try {
      const out = await fillMissingElevation(trace, { liveblocksPublicKey: '', mapboxToken: '', stadiaApiKey: '' });
      expect(out.filled).toBe(false);
      expect(out.trace).toBe(trace);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('Remix import helpers', () => {
  it('routes keypoints with the room default mode, never manual', () => {
    const res = parseFixture(true);
    const remix = toRemixWaypoints(res.track.points);
    const wps = buildRemixWaypoints(remix, remixRoutingMode('manual'));
    expect(wps.length).toBeGreaterThanOrEqual(2);
    expect(wps.length).toBeLessThanOrEqual(30);
    expect(wps.every((w) => w.modeFromPrev === 'trail')).toBe(true);
    expect(remixRoutingMode('direct')).toBe('direct');
    expect(remix.ghost.length).toBeGreaterThan(2);
  });

  it('names the variant from the track or the file', () => {
    expect(importVariantName('Kings Park Wiggle', 'x.gpx')).toBe('Kings Park Wiggle');
    expect(importVariantName(undefined, 'Morning_Run.fit')).toBe('Morning Run');
    expect(importVariantName('', '.gpx')).toBe('Imported route');
    expect(importVariantName('x'.repeat(60), 'a.gpx')).toHaveLength(40);
  });
});
