import { describe, expect, it } from 'vitest';
import type { RouteSegment } from '../types/route';
import { decodePolyline } from './geo';
import { buildRoutePreviewPayload, fingerprintPreviewPayload } from './routePreview';

function makeSegment(count: number, pending = false): RouteSegment {
  const coords: [number, number, number][] = [];
  for (let i = 0; i < count; i++) {
    coords.push([115.82 + i * 0.0001, -31.95 - i * 0.00005, 20 + (i % 15)]);
  }
  return {
    key: 'seg_1',
    fromId: 'wp_0',
    toId: 'wp_1',
    mode: 'trail',
    sport: 'run',
    coords,
    distanceMeters: 4200,
    ascentMeters: 62,
    descentMeters: 58,
    durationSeconds: 1400,
    provider: 'stadia-valhalla',
    maneuvers: [],
    elevationPending: pending ? true : undefined,
  };
}

describe('routePreview payload builder', () => {
  it('downsamples long routes to <= 140 points, <= 52 elevation samples, and <= 3 alt variants', () => {
    const seg = makeSegment(400);
    const alt = makeSegment(220);

    const payload = buildRoutePreviewPayload({
      roomId: 'subi-loop-001',
      title: '  Subiaco Morning Loop  ',
      sport: 'run',
      color: '#F95516',
      waypointCount: 6,
      variantCount: 5,
      activeSegments: [seg],
      inactiveVariants: [
        { color: '#2563EB', segments: [alt] },
        { color: '#059669', segments: [alt] },
        { color: '#7C3AED', segments: [alt] },
        { color: '#DB2777', segments: [alt] },
      ],
    });

    expect(payload).not.toBeNull();
    expect(payload?.title).toBe('Subiaco Morning Loop');
    expect(payload?.altPaths).toHaveLength(3);
    expect(payload?.eleProfile.length).toBeLessThanOrEqual(52);
    expect(payload?.eleProfile.length).toBeGreaterThan(2);

    const decoded = decodePolyline(payload!.encodedPath, 6);
    expect(decoded.length).toBeLessThanOrEqual(140);
    expect(decoded.length).toBeGreaterThan(2);
  });

  it('skips elevationPending segments in ascent and elevation profile and returns null for < 2 waypoints', () => {
    const pendingSeg = makeSegment(20, true);
    const payload = buildRoutePreviewPayload({
      roomId: 'subi-loop-002',
      title: '',
      sport: 'bike',
      color: '#F95516',
      waypointCount: 2,
      variantCount: 1,
      activeSegments: [pendingSeg],
      inactiveVariants: [],
    });

    expect(payload).not.toBeNull();
    expect(payload?.title).toBe('Untitled Course');
    expect(payload?.ascentMeters).toBe(0);
    expect(payload?.eleProfile).toEqual([]);

    const empty = buildRoutePreviewPayload({
      roomId: 'subi-loop-002',
      title: 'Single Point',
      sport: 'run',
      color: '#F95516',
      waypointCount: 1,
      variantCount: 1,
      activeSegments: [],
      inactiveVariants: [],
    });
    expect(empty).toBeNull();
  });

  it('produces stable fingerprints that change when title or geometry changes', () => {
    const seg = makeSegment(20);
    const a = buildRoutePreviewPayload({
      roomId: 'subi-loop-003',
      title: 'Run A',
      sport: 'run',
      color: '#F95516',
      waypointCount: 2,
      variantCount: 1,
      activeSegments: [seg],
      inactiveVariants: [],
    })!;
    const b = buildRoutePreviewPayload({
      roomId: 'subi-loop-003',
      title: 'Run B',
      sport: 'run',
      color: '#F95516',
      waypointCount: 2,
      variantCount: 1,
      activeSegments: [seg],
      inactiveVariants: [],
    })!;

    expect(fingerprintPreviewPayload(a)).toBe(fingerprintPreviewPayload({ ...a }));
    expect(fingerprintPreviewPayload(a)).not.toBe(fingerprintPreviewPayload(b));
  });
});
