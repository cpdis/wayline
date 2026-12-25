import { describe, expect, it } from 'vitest';
import { decodeShape, encodeShape, routeShapeFromSegments, shapeToSvgPath, ROUTE_SHAPE_MAX_POINTS } from './routeShape';
import type { RouteSegment } from '../types/route';

const seg = (coords: [number, number, number][]) => ({ coords }) as unknown as RouteSegment;

describe('routeShape', () => {
  it('round-trips points at 1e-4 degrees', () => {
    const pts: [number, number][] = [
      [115.8412, -31.9601],
      [115.8455, -31.9633],
      [115.8389, -31.9702],
    ];
    expect(decodeShape(encodeShape(pts))).toEqual(pts);
  });

  it('samples a long line down to the cap and keeps both ends', () => {
    const coords: [number, number, number][] = Array.from({ length: 1000 }, (_, i) => [115 + i * 1e-4, -31 - i * 1e-4, 0]);
    const pts = decodeShape(routeShapeFromSegments([seg(coords.slice(0, 500)), seg(coords.slice(500))]));
    expect(pts).toHaveLength(ROUTE_SHAPE_MAX_POINTS);
    expect(pts[0]).toEqual([115, -31]);
    expect(pts.at(-1)![0]).toBeCloseTo(115.0999, 4);
  });

  it('returns null without a line and [] for junk', () => {
    expect(routeShapeFromSegments([seg([[115, -31, 0]])])).toBeNull();
    expect(decodeShape('\u0001\u0002')).toEqual([]);
    expect(shapeToSvgPath(null, 44)).toBeNull();
  });

  it('fits the path inside the box', () => {
    const d = shapeToSvgPath(encodeShape([[115.84, -31.96], [115.86, -31.97], [115.85, -31.99]]), 44, 6)!;
    const nums = d.match(/-?\d+(\.\d+)?/g)!.map(Number);
    expect(Math.min(...nums)).toBeGreaterThanOrEqual(6 - 0.05);
    expect(Math.max(...nums)).toBeLessThanOrEqual(38 + 0.05);
  });
});
