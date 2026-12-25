import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RouteSegment, Waypoint } from '../types/route';
import { enhanceRouteWaypoints } from './routeEnhancer';

// A straight ~4.4 km route heading east through Perth.
const waypoints = [
  { id: 'a', lng: 115.84, lat: -31.955 },
  { id: 'b', lng: 115.8866, lat: -31.955 },
] as Waypoint[];
const coords: [number, number, number][] = Array.from({ length: 41 }, (_, i) => [115.84 + (0.0466 * i) / 40, -31.955, 0]);
const segments = [{ coords } as unknown as RouteSegment];

afterEach(() => vi.unstubAllGlobals());

function stubDiscover(response: () => Response) {
  const fetchMock = vi.fn(async (url: string) => {
    if (url !== '/api/discover') throw new Error(`unexpected direct fetch: ${url}`);
    return response();
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

describe('Spice laneways / trails via /api/discover only', () => {
  it('adds trail detours from Worker candidates', async () => {
    // Two trails ~220 m north of the route at 30% and 70% along.
    stubDiscover(() =>
      Response.json({
        candidates: [
          { lng: 115.854, lat: -31.953, kind: 'dirt trail', score: 10 },
          { lng: 115.8726, lat: -31.953, kind: 'dirt trail', score: 10 },
        ],
        source: 'postpass',
      })
    );
    const result = await enhanceRouteWaypoints('trails', waypoints, segments, {} as never);
    expect(result.addedCount).toBe(2);
    expect(result.name).toBe('+ Trails');
  });

  it('never calls OSM services from the browser, and says trails are unavailable on fallback', async () => {
    const fetchMock = stubDiscover(() => Response.json({ candidates: [], fallback: true }));
    await expect(enhanceRouteWaypoints('trails', waypoints, segments, {} as never)).rejects.toThrow(/temporarily unavailable/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('keeps the "no trails nearby" message for a real empty answer', async () => {
    stubDiscover(() => Response.json({ candidates: [], source: 'postpass' }));
    await expect(enhanceRouteWaypoints('trails', waypoints, segments, {} as never)).rejects.toThrow(/No mapped trails/);
  });

  it('still builds a laneway-costing variant when OSM data is unavailable', async () => {
    const fetchMock = stubDiscover(() => new Response('down', { status: 503 }));
    const result = await enhanceRouteWaypoints('laneways', waypoints, segments, {} as never);
    expect(result.prefs).toEqual({ preferLaneways: true });
    expect(result.addedCount).toBe(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
