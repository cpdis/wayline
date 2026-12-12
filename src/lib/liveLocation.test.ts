import { describe, expect, it } from 'vitest';
import {
  chooseHeading,
  circlePolygon,
  COMPASS_STALE_MS,
  headingFromOrientation,
  normalizeDeg,
  unwrapDeg,
} from './liveLocation';

describe('normalizeDeg', () => {
  it('wraps into [0, 360)', () => {
    expect(normalizeDeg(370)).toBe(10);
    expect(normalizeDeg(-10)).toBe(350);
    expect(normalizeDeg(360)).toBe(0);
  });
});

describe('headingFromOrientation', () => {
  it('uses iOS webkitCompassHeading and adds screen rotation', () => {
    expect(headingFromOrientation({ alpha: 12, webkitCompassHeading: 45 })).toBe(45);
    expect(headingFromOrientation({ alpha: 12, webkitCompassHeading: 300 }, 90)).toBe(30);
  });

  it('ignores an uncalibrated iOS compass', () => {
    expect(
      headingFromOrientation({ alpha: 12, webkitCompassHeading: 45, webkitCompassAccuracy: -1 })
    ).toBeNull();
  });

  it('converts absolute alpha (counter-clockwise) to a clockwise heading', () => {
    expect(headingFromOrientation({ alpha: 90, absolute: true })).toBe(270);
    expect(headingFromOrientation({ alpha: 0, absolute: true })).toBe(0);
  });

  it('returns null for relative orientation', () => {
    expect(headingFromOrientation({ alpha: 90, absolute: false })).toBeNull();
    expect(headingFromOrientation({ alpha: null })).toBeNull();
  });
});

describe('chooseHeading', () => {
  const now = 100_000;
  it('prefers a fresh compass reading', () => {
    expect(chooseHeading({ deg: 10, at: now - 500 }, { course: 200, speed: 3 }, now)).toBe(10);
  });

  it('falls back to GPS course while moving', () => {
    expect(
      chooseHeading({ deg: 10, at: now - COMPASS_STALE_MS - 1 }, { course: 200, speed: 3 }, now)
    ).toBe(200);
    expect(chooseHeading(null, { course: 200, speed: 3 }, now)).toBe(200);
  });

  it('shows no heading when standing still without a compass', () => {
    expect(chooseHeading(null, { course: 200, speed: 0.2 }, now)).toBeNull();
    expect(chooseHeading(null, { course: null, speed: 3 }, now)).toBeNull();
    expect(chooseHeading(null, null, now)).toBeNull();
  });
});

describe('unwrapDeg', () => {
  it('turns the short way across north', () => {
    expect(unwrapDeg(350, 10)).toBe(370);
    expect(unwrapDeg(10, 350)).toBe(-10);
    expect(unwrapDeg(370, 20)).toBe(380);
  });
});

describe('circlePolygon', () => {
  it('is a closed ring roughly radius metres from the centre', () => {
    const ring = circlePolygon(115.86, -31.95, 100, 32);
    expect(ring).toHaveLength(33);
    expect(ring[0]).toEqual(ring[32]);
    // East point: 100 m of longitude at -31.95° latitude.
    const metresPerDegLng = 111_319.49 * Math.cos((-31.95 * Math.PI) / 180);
    expect((ring[0]![0] - 115.86) * metresPerDegLng).toBeCloseTo(100, 0);
  });
});
