import { describe, expect, it } from 'vitest';
import { diffRoutes, type LngLat } from './routeDiff';

// ~0.0009° latitude ≈ 100 m.
const line = (pts: [number, number][]): LngLat[] => pts.map(([x, y]) => [115.76 + x * 0.0009, -31.91 + y * 0.0009]);

describe('diffRoutes', () => {
  it('finds nothing between identical lines', () => {
    const a = line([[0, 0], [10, 0]]);
    const d = diffRoutes([a], [a]);
    expect(d.added).toEqual([]);
    expect(d.removed).toEqual([]);
  });

  it('finds a detour added in the middle of a straight line', () => {
    const before = line([[0, 0], [10, 0]]);
    const after = line([[0, 0], [4, 0], [4, 5], [6, 5], [6, 0], [10, 0]]);
    const d = diffRoutes([after], [before]);
    expect(d.added).toHaveLength(1);
    // Out 500 m, across ~170 m, back 500 m, less the 25 m tolerance at each end.
    expect(d.addedMeters).toBeGreaterThan(950);
    expect(d.addedMeters).toBeLessThan(1250);
    // The straight stretch between 4 and 6 is gone from the new line.
    expect(d.removed).toHaveLength(1);
    expect(d.removedMeters).toBeGreaterThan(90);
    expect(d.removedMeters).toBeLessThan(200);
  });

  it('tests long straight legs along their length', () => {
    const before = line([[0, 0], [5, 3], [10, 0]]);
    const after = line([[0, 0], [10, 0]]);
    expect(diffRoutes([after], [before]).added).toHaveLength(1);
  });
});
