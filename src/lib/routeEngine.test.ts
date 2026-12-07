import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApiKeysConfig, RouteSegment, Waypoint } from '../types/route';
import { encodePolyline6 } from './geo';
import { RouteEngine } from './routeEngine';
import { clearLocalSegmentCaches } from './routing';

const KEYS: ApiKeysConfig = {
  liveblocksPublicKey: '',
  mapboxToken: '',
  stadiaApiKey: '',
};

function makeWp(index: number, lngOffset = 0, latOffset = 0): Waypoint {
  return {
    id: `wp_${index}`,
    lng: 115.82 + index * 0.002 + lngOffset,
    lat: -31.95 + latOffset,
    modeFromPrev: 'trail',
  };
}

function makeValhallaLeg(from: { lon: number; lat: number }, to: { lon: number; lat: number }, withInlineElevation = true) {
  const midLng = (from.lon + to.lon) / 2;
  const midLat = (from.lat + to.lat) / 2 + 0.0001;
  const pts: [number, number][] = [
    [from.lon, from.lat],
    [midLng, midLat],
    [to.lon, to.lat],
  ];
  const leg: Record<string, unknown> = {
    shape: encodePolyline6(pts),
    summary: { length: 0.2, time: 110 },
    maneuvers: [],
  };
  if (withInlineElevation) {
    leg.elevation_interval = 30;
    leg.elevation = [20, 22, 24, 26, 28, 30, 32, 34];
  }
  return leg;
}

describe('RouteEngine & routing core (Phases 0 & 1)', () => {
  beforeEach(() => {
    clearLocalSegmentCaches();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('uses inline Valhalla elevation_interval so a single append issues 1 HTTP request and 0 elevation calls', async () => {
    const routeCalls: unknown[] = [];
    const eleCalls: unknown[] = [];

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const body = JSON.parse(String(init?.body ?? '{}'));
        if (url === '/api/route') {
          routeCalls.push(body);
          const locs = body.locations as Array<{ lon: number; lat: number }>;
          const legs = [];
          for (let i = 0; i < locs.length - 1; i++) {
            legs.push(makeValhallaLeg(locs[i], locs[i + 1], true));
          }
          return new Response(JSON.stringify({ trip: { legs } }), {
            status: 200,
            headers: { 'X-Wayline-Provider': 'stadia-valhalla' },
          });
        }
        if (url === '/api/elevation') {
          eleCalls.push(body);
          return new Response(JSON.stringify({ height: [25, 26, 27] }), { status: 200 });
        }
        return new Response('', { status: 404 });
      })
    );

    const emitted: Array<{ segs: RouteSegment[]; routing: boolean }> = [];
    const computed: RouteSegment[] = [];
    const engine = new RouteEngine({
      keys: KEYS,
      onSegments: (_id, segs, routing) => emitted.push({ segs, routing }),
      onComputed: (segs) => computed.push(...segs),
    });

    const wps = [makeWp(0), makeWp(1)];
    engine.setInputs('run', [{ id: 'main', waypoints: wps, prefs: {} }], {});

    // Immediate placeholder emitted synchronously
    expect(emitted.length).toBe(1);
    expect(emitted[0].segs[0].mode).toBe('manual');

    await vi.advanceTimersByTimeAsync(100);

    expect(routeCalls.length).toBe(1);
    expect((routeCalls[0] as { elevation_interval?: number }).elevation_interval).toBe(30);
    expect(eleCalls.length).toBe(0);

    const latest = emitted[emitted.length - 1];
    expect(latest.routing).toBe(false);
    expect(latest.segs[0].mode).toBe('trail');
    expect(latest.segs[0].ascentMeters).toBeGreaterThan(0);
    expect(computed.length).toBe(1);
    engine.dispose();
  });

  it('coalesces 25 clicks 60 ms apart into <= 3 route requests with all 25 legs snapped', async () => {
    let routeCalls = 0;

    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const body = JSON.parse(String(init?.body ?? '{}'));
        const signal = init?.signal;

        return new Promise<Response>((resolve, reject) => {
          if (signal?.aborted) {
            reject(new DOMException('Aborted', 'AbortError'));
            return;
          }
          const onAbort = () => reject(new DOMException('Aborted', 'AbortError'));
          signal?.addEventListener('abort', onAbort, { once: true });

          setTimeout(() => {
            signal?.removeEventListener('abort', onAbort);
            if (url === '/api/route') {
              routeCalls++;
              const locs = body.locations as Array<{ lon: number; lat: number }>;
              const legs = [];
              for (let i = 0; i < locs.length - 1; i++) {
                legs.push(makeValhallaLeg(locs[i], locs[i + 1], true));
              }
              resolve(
                new Response(JSON.stringify({ trip: { legs } }), {
                  status: 200,
                  headers: { 'X-Wayline-Provider': 'stadia-valhalla' },
                })
              );
            } else {
              resolve(new Response('', { status: 404 }));
            }
          }, 120);
        });
      })
    );

    let latestSegs: RouteSegment[] = [];
    const engine = new RouteEngine({
      keys: KEYS,
      onSegments: (_id, segs) => {
        latestSegs = segs;
      },
      onComputed: () => {},
    });

    const wps: Waypoint[] = [makeWp(0)];
    for (let i = 1; i <= 25; i++) {
      wps.push(makeWp(i));
      engine.setInputs('run', [{ id: 'main', waypoints: [...wps], prefs: {} }], {});
      await vi.advanceTimersByTimeAsync(60);
    }

    await vi.advanceTimersByTimeAsync(1000);

    // 25 legs exceed max Valhalla chunk (18), so 2 requests (18 + 7)
    expect(routeCalls).toBeLessThanOrEqual(3);
    expect(latestSegs.length).toBe(25);
    expect(latestSegs.every((s) => s.mode === 'trail')).toBe(true);
    engine.dispose();
  });

  it('preserves snapped legs without flashing dashed on append (two-level stale cache + no abort on append)', async () => {
    let aborts = 0;

    vi.stubGlobal(
      'fetch',
      vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? '{}'));
        const signal = init?.signal;
        return new Promise<Response>((resolve, reject) => {
          const onAbort = () => {
            aborts++;
            reject(new DOMException('Aborted', 'AbortError'));
          };
          signal?.addEventListener('abort', onAbort, { once: true });

          setTimeout(() => {
            signal?.removeEventListener('abort', onAbort);
            const locs = body.locations as Array<{ lon: number; lat: number }>;
            const legs = [];
            for (let i = 0; i < locs.length - 1; i++) {
              legs.push(makeValhallaLeg(locs[i], locs[i + 1], true));
            }
            resolve(
              new Response(JSON.stringify({ trip: { legs } }), {
                status: 200,
                headers: { 'X-Wayline-Provider': 'stadia-valhalla' },
              })
            );
          }, 150);
        });
      })
    );

    const history: RouteSegment[][] = [];
    const engine = new RouteEngine({
      keys: KEYS,
      onSegments: (_id, segs) => history.push(segs),
      onComputed: () => {},
    });

    // Step 1: snap leg 0
    const wp0 = makeWp(0);
    const wp1 = makeWp(1);
    engine.setInputs('run', [{ id: 'main', waypoints: [wp0, wp1], prefs: {} }], {});
    await vi.advanceTimersByTimeAsync(400);

    const snappedLeg0 = history[history.length - 1][0];
    expect(snappedLeg0.mode).toBe('trail');

    // Step 2: append wp2 — leg 0 must NEVER revert to dashed/manual!
    history.length = 0;
    const wp2 = makeWp(2);
    engine.setInputs('run', [{ id: 'main', waypoints: [wp0, wp1, wp2], prefs: {} }], {});
    expect(history[0][0]).toBe(snappedLeg0);
    expect(history[0][0].mode).toBe('trail');

    // Step 3: append wp3 while wp2 request is in flight — must NOT abort in-flight request!
    await vi.advanceTimersByTimeAsync(110); // past 80ms debounce, inside 150ms request
    const wp3 = makeWp(3);
    engine.setInputs('run', [{ id: 'main', waypoints: [wp0, wp1, wp2, wp3], prefs: {} }], {});
    await vi.advanceTimersByTimeAsync(800);

    expect(aborts).toBe(0);
    const finalSegs = history[history.length - 1];
    expect(finalSegs.length).toBe(3);
    expect(finalSegs.every((s) => s.mode === 'trail')).toBe(true);
    engine.dispose();
  });

  it('aborts in-flight run on mid-route move and never caches aborted leg as manual', async () => {
    let aborts = 0;

    vi.stubGlobal(
      'fetch',
      vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? '{}'));
        const signal = init?.signal;
        return new Promise<Response>((resolve, reject) => {
          const onAbort = () => {
            aborts++;
            reject(new DOMException('Aborted', 'AbortError'));
          };
          signal?.addEventListener('abort', onAbort, { once: true });

          setTimeout(() => {
            signal?.removeEventListener('abort', onAbort);
            const locs = body.locations as Array<{ lon: number; lat: number }>;
            const legs = [];
            for (let i = 0; i < locs.length - 1; i++) {
              legs.push(makeValhallaLeg(locs[i], locs[i + 1], true));
            }
            resolve(
              new Response(JSON.stringify({ trip: { legs } }), {
                status: 200,
                headers: { 'X-Wayline-Provider': 'stadia-valhalla' },
              })
            );
          }, 200);
        });
      })
    );

    let latestSegs: RouteSegment[] = [];
    const computed: RouteSegment[] = [];
    const engine = new RouteEngine({
      keys: KEYS,
      onSegments: (_id, segs) => {
        latestSegs = segs;
      },
      onComputed: (segs) => computed.push(...segs),
    });

    const wp0 = makeWp(0);
    const wp1 = makeWp(1);
    engine.setInputs('run', [{ id: 'main', waypoints: [wp0, wp1], prefs: {} }], {});
    await vi.advanceTimersByTimeAsync(120); // in-flight now

    // Move wp1 mid-flight -> must abort
    const wp1Moved = makeWp(1, 0.001, 0.001);
    engine.setInputs('run', [{ id: 'main', waypoints: [wp0, wp1Moved], prefs: {} }], {});
    await vi.advanceTimersByTimeAsync(500);

    expect(aborts).toBe(1);
    expect(latestSegs[0].mode).toBe('trail');
    expect(computed.every((s) => s.mode === 'trail')).toBe(true);
    engine.dispose();
  });

  it('retries transient HTTP 429 with backoff without caching a manual line', async () => {
    let attempts = 0;

    vi.stubGlobal(
      'fetch',
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        attempts++;
        if (attempts <= 2) {
          return new Response('Rate limited', { status: 429 });
        }
        const body = JSON.parse(String(init?.body ?? '{}'));
        const locs = body.locations as Array<{ lon: number; lat: number }>;
        return new Response(
          JSON.stringify({ trip: { legs: [makeValhallaLeg(locs[0], locs[1], true)] } }),
          { status: 200, headers: { 'X-Wayline-Provider': 'stadia-valhalla' } }
        );
      })
    );

    let latestSegs: RouteSegment[] = [];
    const computed: RouteSegment[] = [];
    const engine = new RouteEngine({
      keys: KEYS,
      onSegments: (_id, segs) => {
        latestSegs = segs;
      },
      onComputed: (segs) => computed.push(...segs),
    });

    engine.setInputs('run', [{ id: 'main', waypoints: [makeWp(0), makeWp(1)], prefs: {} }], {});

    // First attempt fails with 429 -> nothing synced to cacheSegments!
    await vi.advanceTimersByTimeAsync(100);
    expect(attempts).toBe(1);
    expect(computed.length).toBe(0);
    expect(latestSegs[0].elevationPending).toBe(true);

    // Retry #1 after 1000ms -> 429 again
    await vi.advanceTimersByTimeAsync(1050);
    expect(attempts).toBe(2);
    expect(computed.length).toBe(0);

    // Retry #2 after 2000ms -> succeeds!
    await vi.advanceTimersByTimeAsync(2050);
    expect(attempts).toBe(3);
    expect(latestSegs[0].mode).toBe('trail');
    expect(computed.length).toBe(1);
    engine.dispose();
  });

  it('falls back to manual bridge on confirmed HTTP 400 unroutable', async () => {
    const { decodePolyline } = await import('./geo');
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === '/api/route') {
          return new Response(JSON.stringify({ error: 'No path found' }), { status: 400 });
        }
        if (url === '/api/elevation') {
          const body = JSON.parse(String(init?.body ?? '{}')) as { encoded_polyline: string };
          const pts = decodePolyline(body.encoded_polyline, 6);
          return new Response(JSON.stringify({ height: pts.map((_, i) => 10 + i * 2) }), {
            status: 200,
          });
        }
        return new Response('', { status: 404 });
      })
    );

    let latestSegs: RouteSegment[] = [];
    const engine = new RouteEngine({
      keys: KEYS,
      onSegments: (_id, segs) => {
        latestSegs = segs;
      },
      onComputed: () => {},
    });

    engine.setInputs('run', [{ id: 'main', waypoints: [makeWp(0), makeWp(1)], prefs: {} }], {});
    await vi.advanceTimersByTimeAsync(200);

    expect(latestSegs[0].mode).toBe('manual');
    expect(latestSegs[0].elevationPending).toBeUndefined();
    expect(latestSegs[0].ascentMeters).toBeGreaterThan(0);
    engine.dispose();
  });

  it('keeps valid legs from a multi-leg response and re-routes only over-snapped legs', async () => {
    const { decodePolyline } = await import('./geo');
    const routeRequests: number[] = [];

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === '/api/route') {
          const body = JSON.parse(String(init?.body ?? '{}')) as {
            locations: Array<{ lon: number; lat: number }>;
          };
          routeRequests.push(body.locations.length);
          if (body.locations.length === 4) {
            // Leg 0 and Leg 2 snap cleanly; Leg 1 drifts > 200m off target!
            return new Response(
              JSON.stringify({
                trip: {
                  legs: [
                    makeValhallaLeg(body.locations[0], body.locations[1], true),
                    makeValhallaLeg(
                      body.locations[1],
                      { lon: body.locations[2].lon + 0.004, lat: body.locations[2].lat + 0.004 },
                      true
                    ),
                    makeValhallaLeg(body.locations[2], body.locations[3], true),
                  ],
                },
              }),
              { status: 200, headers: { 'X-Wayline-Provider': 'stadia-valhalla' } }
            );
          }
          // Single-leg retry for the failing middle leg: unroutable (400) -> falls back to manual
          return new Response(JSON.stringify({ error: 'Unroutable island' }), { status: 400 });
        }
        if (url === '/api/elevation') {
          const body = JSON.parse(String(init?.body ?? '{}')) as { encoded_polyline: string };
          const pts = decodePolyline(body.encoded_polyline, 6);
          return new Response(JSON.stringify({ height: pts.map(() => 20) }), { status: 200 });
        }
        return new Response('', { status: 404 });
      })
    );

    let latestSegs: RouteSegment[] = [];
    const engine = new RouteEngine({
      keys: KEYS,
      onSegments: (_id, segs) => {
        latestSegs = segs;
      },
      onComputed: () => {},
    });

    engine.setInputs(
      'run',
      [{ id: 'main', waypoints: [makeWp(0), makeWp(1), makeWp(2), makeWp(3)], prefs: {} }],
      {}
    );
    await vi.advanceTimersByTimeAsync(200);

    // 1 multi-leg request (4 locs) + 2 retries (normal + island) ONLY for leg 1 (never re-requested legs 0 or 2!)
    expect(routeRequests).toEqual([4, 2, 2]);
    expect(latestSegs.map((s) => s.mode)).toEqual(['trail', 'manual', 'trail']);
    engine.dispose();
  });

  it('emits snapped geometry before fallback elevation completes and skips duplicate emits on sharedCache update', async () => {
    let resolveEle!: (res: Response) => void;

    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === '/api/route') {
          const body = JSON.parse(String(init?.body ?? '{}'));
          const locs = body.locations as Array<{ lon: number; lat: number }>;
          return Promise.resolve(
            new Response(
              JSON.stringify({ trip: { legs: [makeValhallaLeg(locs[0], locs[1], false)] } }),
              { status: 200, headers: { 'X-Wayline-Provider': 'stadia-valhalla' } }
            )
          );
        }
        return new Promise<Response>((resolve) => {
          resolveEle = resolve;
        });
      })
    );

    const emits: RouteSegment[][] = [];
    const computed: RouteSegment[] = [];
    const engine = new RouteEngine({
      keys: KEYS,
      onSegments: (_id, segs) => emits.push(segs),
      onComputed: (segs) => computed.push(...segs),
    });

    const wps = [makeWp(0), makeWp(1)];
    engine.setInputs('run', [{ id: 'main', waypoints: wps, prefs: {} }], {});
    await vi.advanceTimersByTimeAsync(100);

    // Geometry is already drawn as snapped ('trail') with elevationPending: true before /api/elevation resolves!
    const preEle = emits[emits.length - 1][0];
    expect(preEle.mode).toBe('trail');
    expect(preEle.elevationPending).toBe(true);
    expect(computed.length).toBe(0);

    // Resolve /api/elevation
    resolveEle(new Response(JSON.stringify({ height: [15, 20, 25] }), { status: 200 }));
    await vi.advanceTimersByTimeAsync(10);

    const postEle = emits[emits.length - 1][0];
    expect(postEle.mode).toBe('trail');
    expect(postEle.elevationPending).toBeUndefined();
    expect(computed.length).toBe(1);

    // Feeding the computed segment back through sharedCache must produce ZERO extra emits!
    const emitCountBefore = emits.length;
    engine.setInputs('run', [{ id: 'main', waypoints: wps, prefs: {} }], {
      [computed[0].key]: computed[0],
    });
    expect(emits.length).toBe(emitCountBefore);
    engine.dispose();
  });
});
