import { describe, expect, it } from 'vitest';
import type { RouteSegment } from '../types/route';
import { buildRouteGradientView, getRouteGradientView, routeGeometryKey } from './routeGradientLayer';
import { meridianRoute } from './testRoutes';

function seg(key: string, coords: [number, number, number][], extra: Partial<RouteSegment> = {}): RouteSegment {
  return {
    key,
    fromId: 'a',
    toId: 'b',
    mode: 'trail',
    sport: 'run',
    coords,
    distanceMeters: 0,
    ascentMeters: 0,
    descentMeters: 0,
    durationSeconds: 0,
    provider: 'stadia-valhalla',
    maneuvers: [],
    ...extra,
  };
}

// 2 km: flat, then a 10% climb for 400 m, then flat.
const hilly = meridianRoute(2000, (d) => 20 + (d < 800 ? 0 : Math.min(400, d - 800) * 0.1));
const legA = seg('k1', hilly.slice(0, 101));
const legB = seg('k2', hilly.slice(100));

describe('route gradient view', () => {
  it('produces one LineString and a valid line-gradient for a hilly route', () => {
    const view = buildRouteGradientView([legA, legB]);
    expect(view.status).toBe('ready');
    if (view.status !== 'ready') return;
    expect(view.coordinates).toHaveLength(hilly.length); // junction vertex not duplicated
    const [op, interp, input, ...stops] = view.expression;
    expect([op, interp, input]).toEqual(['interpolate', ['linear'], ['line-progress']]);
    const positions = stops.filter((v): v is number => typeof v === 'number');
    expect(positions[0]).toBe(0);
    expect(positions[positions.length - 1]).toBe(1);
    for (let i = 1; i < positions.length; i++) expect(positions[i]!).toBeGreaterThan(positions[i - 1]!);
    expect(stops).toContain('#f97316'); // the 10% stretch is "steep" (7–11%)
    expect(view.bands.reduce((a, b) => a + b.roundedPercent, 0)).toBe(100);
  });

  it('falls back while elevation is pending or absent', () => {
    expect(buildRouteGradientView([legA, { ...legB, elevationPending: true }]).status).toBe('pending');
    const flatZero = meridianRoute(500, () => 0);
    expect(buildRouteGradientView([seg('z', flatZero)]).status).toBe('no-elevation');
    expect(buildRouteGradientView([]).status).toBe('none');
  });

  it('recomputes only when the geometry key changes', () => {
    const first = getRouteGradientView([legA, legB]);
    // New array and segment objects with the same keys: memo hit.
    expect(getRouteGradientView([{ ...legA }, { ...legB }])).toBe(first);
    expect(routeGeometryKey([legA, legB])).not.toBe(routeGeometryKey([legA, { ...legB, key: 'k3' }]));
    expect(getRouteGradientView([legA, { ...legB, key: 'k3' }])).not.toBe(first);
  });
});
