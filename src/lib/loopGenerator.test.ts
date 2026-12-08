import { describe, expect, it } from 'vitest';
import { haversineMeters } from './geo';
import {
  compassName,
  DEFAULT_DETOUR_FACTOR,
  generateLoopCandidates,
  isWithinTolerance,
  polylineLengthMeters,
  rescaleLoop,
  suggestLoopName,
  type LoopCandidate,
} from './loopGenerator';

const start = { lng: 115.8605, lat: -31.9505 };

describe('generateLoopCandidates', () => {
  const candidates = generateLoopCandidates({ start, targetDistanceMeters: 10000 });

  it('returns 3 closed loops starting and ending at the start', () => {
    expect(candidates).toHaveLength(3);
    for (const c of candidates) {
      expect(c.waypoints.length).toBeGreaterThanOrEqual(4);
      expect(c.waypoints[0]).toEqual(start);
      expect(c.waypoints[c.waypoints.length - 1]).toEqual(start);
    }
  });

  it('spreads candidates over distinct bearings with distinct waypoints', () => {
    expect(candidates.map((c) => c.bearingDegrees)).toEqual([0, 120, 240]);
    expect(new Set(candidates.map((c) => c.id)).size).toBe(3);
    const mids = candidates.map((c) => c.waypoints[1]!);
    for (let i = 0; i < mids.length; i++) {
      for (let j = i + 1; j < mids.length; j++) {
        expect(haversineMeters(mids[i]!.lng, mids[i]!.lat, mids[j]!.lng, mids[j]!.lat)).toBeGreaterThan(500);
      }
    }
    expect(candidates.map((c) => c.shape)).toEqual(['triangle', 'teardrop', 'triangle']);
  });

  it('sizes polygons using the detour factor', () => {
    for (const c of candidates) {
      expect(c.detourFactor).toBe(DEFAULT_DETOUR_FACTOR);
      expect(c.polygonMeters).toBeCloseTo(polylineLengthMeters(c.waypoints), 6);
      expect(Math.abs(c.estimatedRoutedMeters - 10000) / 10000).toBeLessThan(0.001);
    }
    // Equilateral triangle: perimeter = 3r.
    expect(candidates[0]!.polygonMeters / candidates[0]!.radiusMeters).toBeCloseTo(3, 2);
  });

  it('is deterministic and responds to the seed bearing', () => {
    expect(generateLoopCandidates({ start, targetDistanceMeters: 10000 })).toEqual(candidates);
    const rotated = generateLoopCandidates({ start, targetDistanceMeters: 10000, seedBearing: 45 });
    expect(rotated.map((c) => c.bearingDegrees)).toEqual([45, 165, 285]);
    expect(rotated[0]!.waypoints).not.toEqual(candidates[0]!.waypoints);
  });

  it('rejects invalid input', () => {
    expect(() => generateLoopCandidates({ start, targetDistanceMeters: 0 })).toThrow(RangeError);
    expect(() => generateLoopCandidates({ start: { lng: 0, lat: 95 }, targetDistanceMeters: 5000 })).toThrow(
      RangeError
    );
  });
});

describe('rescaleLoop', () => {
  /** Fake router: an area with more circuity than assumed and a mild non-linearity. */
  const route = (c: LoopCandidate) => c.polygonMeters * (1.45 + c.polygonMeters / 200000);

  it('converges within tolerance in one correction', () => {
    for (const target of [5000, 10000, 21100]) {
      for (const c of generateLoopCandidates({ start, targetDistanceMeters: target })) {
        const first = route(c);
        expect(isWithinTolerance(first, target)).toBe(false);
        const fixed = rescaleLoop(c, first, target);
        const second = route(fixed);
        expect(isWithinTolerance(second, target)).toBe(true);
        expect(Math.abs(second - target)).toBeLessThan(Math.abs(first - target));
        expect(fixed.waypoints[0]).toEqual(start);
        expect(fixed.waypoints[fixed.waypoints.length - 1]).toEqual(start);
        expect(fixed.bearingDegrees).toBe(c.bearingDegrees);
        expect(fixed.id).toBe(c.id);
      }
    }
  });

  it('is exact for a linear router and records the observed detour factor', () => {
    const [c] = generateLoopCandidates({ start, targetDistanceMeters: 8000 });
    const fixed = rescaleLoop(c!, c!.polygonMeters * 1.6);
    expect(fixed.detourFactor).toBeCloseTo(1.6, 9);
    expect(fixed.polygonMeters * 1.6).toBeCloseTo(8000, -1);
  });

  it('clamps extreme corrections and ignores invalid routed distances', () => {
    const [c] = generateLoopCandidates({ start, targetDistanceMeters: 8000 });
    expect(rescaleLoop(c!, 80000).radiusMeters).toBeCloseTo(c!.radiusMeters * 0.5, 6);
    expect(rescaleLoop(c!, 0)).toBe(c);
  });
});

describe('isWithinTolerance', () => {
  it('uses ±8% by default', () => {
    expect(isWithinTolerance(10800, 10000)).toBe(true);
    expect(isWithinTolerance(10801, 10000)).toBe(false);
    expect(isWithinTolerance(9200, 10000)).toBe(true);
    expect(isWithinTolerance(9000, 10000, 0.1)).toBe(true);
    expect(isWithinTolerance(10000, 0)).toBe(false);
  });
});

describe('suggestLoopName', () => {
  it('names loops by compass bearing and distance', () => {
    expect(suggestLoopName({ bearingDegrees: 0, distanceMeters: 10200 })).toBe('North Loop 10.2 km');
    expect(suggestLoopName({ bearingDegrees: 118, distanceMeters: 9800, kind: 'Trail' })).toBe(
      'Southeast Trail 9.8 km'
    );
    expect(suggestLoopName({ bearingDegrees: 350, distanceMeters: 16093.44, unit: 'mi' })).toBe(
      'North Loop 10.0 mi'
    );
    expect(compassName(-90)).toBe('West');
    expect(compassName(247)).toBe('Southwest');
  });
});
