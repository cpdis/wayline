import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApiKeysConfig, RouteSegment, Waypoint } from '../types/route';
import { encodePolyline6 } from './geo';
import { RouteEngine } from './routeEngine';
import { buildLegKey, clearLocalSegmentCaches } from './routing';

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
            const from = locs[i];
            const to = locs[i + 1];
            if (from && to) legs.push(makeValhallaLeg(from, to, true));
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
    expect(emitted[0]?.segs[0]?.mode).toBe('manual');

    await vi.advanceTimersByTimeAsync(100);

    expect(routeCalls.length).toBe(1);
    expect((routeCalls[0] as { elevation_interval?: number }).elevation_interval).toBe(30);
    expect(eleCalls.length).toBe(0);

    const latest = emitted[emitted.length - 1];
    expect(latest?.routing).toBe(false);
    expect(latest?.segs[0]?.mode).toBe('trail');
    expect(latest?.segs[0]?.ascentMeters).toBeGreaterThan(0);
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
                const from = locs[i];
                const to = locs[i + 1];
                if (from && to) legs.push(makeValhallaLeg(from, to, true));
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
              const from = locs[i];
              const to = locs[i + 1];
              if (from && to) legs.push(makeValhallaLeg(from, to, true));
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

    const snappedLeg0 = history[history.length - 1]?.[0];
    expect(snappedLeg0?.mode).toBe('trail');

    // Step 2: append wp2 — leg 0 must NEVER revert to dashed/manual!
    history.length = 0;
    const wp2 = makeWp(2);
    engine.setInputs('run', [{ id: 'main', waypoints: [wp0, wp1, wp2], prefs: {} }], {});
    expect(history[0]?.[0]).toBe(snappedLeg0);
    expect(history[0]?.[0]?.mode).toBe('trail');

    // Step 3: append wp3 while wp2 request is in flight — must NOT abort in-flight request!
    await vi.advanceTimersByTimeAsync(110); // past 80ms debounce, inside 150ms request
    const wp3 = makeWp(3);
    engine.setInputs('run', [{ id: 'main', waypoints: [wp0, wp1, wp2, wp3], prefs: {} }], {});
    await vi.advanceTimersByTimeAsync(800);

    expect(aborts).toBe(0);
    const finalSegs = history[history.length - 1] ?? [];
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
              const from = locs[i];
              const to = locs[i + 1];
              if (from && to) legs.push(makeValhallaLeg(from, to, true));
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
    expect(latestSegs[0]?.mode).toBe('trail');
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
          JSON.stringify({ trip: { legs: [makeValhallaLeg(locs[0]!, locs[1]!, true)] } }),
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
    expect(latestSegs[0]?.elevationPending).toBe(true);

    // Retry #1 after 1000ms -> 429 again
    await vi.advanceTimersByTimeAsync(1050);
    expect(attempts).toBe(2);
    expect(computed.length).toBe(0);

    // Retry #2 after 2000ms -> succeeds!
    await vi.advanceTimersByTimeAsync(2050);
    expect(attempts).toBe(3);
    expect(latestSegs[0]?.mode).toBe('trail');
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

    expect(latestSegs[0]?.mode).toBe('manual');
    expect(latestSegs[0]?.elevationPending).toBeUndefined();
    expect(latestSegs[0]?.ascentMeters).toBeGreaterThan(0);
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
            const [l0, l1, l2, l3] = body.locations;
            // Leg 0 and Leg 2 snap cleanly; Leg 1 drifts > 200m off target!
            return new Response(
              JSON.stringify({
                trip: {
                  legs: [
                    makeValhallaLeg(l0!, l1!, true),
                    makeValhallaLeg(l1!, { lon: l2!.lon + 0.004, lat: l2!.lat + 0.004 }, true),
                    makeValhallaLeg(l2!, l3!, true),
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
              JSON.stringify({ trip: { legs: [makeValhallaLeg(locs[0]!, locs[1]!, false)] } }),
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
    const preEle = emits[emits.length - 1]?.[0];
    expect(preEle?.mode).toBe('trail');
    expect(preEle?.elevationPending).toBe(true);
    expect(computed.length).toBe(0);

    // Resolve /api/elevation
    resolveEle(new Response(JSON.stringify({ height: [15, 20, 25] }), { status: 200 }));
    await vi.advanceTimersByTimeAsync(10);

    const postEle = emits[emits.length - 1]?.[0];
    expect(postEle?.mode).toBe('trail');
    expect(postEle?.elevationPending).toBeUndefined();
    expect(computed.length).toBe(1);

    // Feeding the computed segment back through sharedCache must produce ZERO extra emits!
    const emitCountBefore = emits.length;
    const firstComputed = computed[0]!;
    engine.setInputs('run', [{ id: 'main', waypoints: wps, prefs: {} }], {
      [firstComputed.key]: firstComputed,
    });
    expect(emits.length).toBe(emitCountBefore);
    engine.dispose();
  });

  // --- TLC RouteEngineRetry.tla regression tests ---

  it('clears the routing spinner immediately during backoff sleep (TLC NoStuckSpinner)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('Rate limited', { status: 429 }))
    );

    const routingStates: boolean[] = [];
    const engine = new RouteEngine({
      keys: KEYS,
      onSegments: (_id, _segs, routing) => routingStates.push(routing),
      onComputed: () => {},
    });

    engine.setInputs('run', [{ id: 'main', waypoints: [makeWp(0), makeWp(1)], prefs: {} }], {});

    // After 80ms debounce + 429 failure, engine enters 1000ms backoff sleep: spinner MUST be false!
    await vi.advanceTimersByTimeAsync(120);
    expect(routingStates[routingStates.length - 1]).toBe(false);
    engine.dispose();
  });

  it('cancels stale retry timer when a concurrent run succeeds (TLC NoStaleRetryTimer)', async () => {
    let callNum = 0;
    let resolveSlowSuccess!: (res: Response) => void;

    vi.stubGlobal(
      'fetch',
      vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
        callNum++;
        const body = JSON.parse(String(init?.body ?? '{}'));
        const locs = body.locations as Array<{ lon: number; lat: number }>;

        // Run #1 (18 legs): fails fast with 429 -> schedules 1000ms retryTimer
        if (callNum === 1) {
          return Promise.resolve(new Response('Busy', { status: 429 }));
        }
        // Run #2 (remaining 2 legs): succeeds slightly later -> must clear stale retryTimer
        if (callNum === 2) {
          return new Promise<Response>((resolve) => {
            resolveSlowSuccess = resolve;
          });
        }
        // Run #3 (triggered immediately by pumpAll after run #2 succeeds): succeeds for chunk 1
        const legs = [];
        for (let i = 0; i < locs.length - 1; i++) {
          legs.push(makeValhallaLeg(locs[i]!, locs[i + 1]!, true));
        }
        return Promise.resolve(
          new Response(JSON.stringify({ trip: { legs } }), {
            status: 200,
            headers: { 'X-Wayline-Provider': 'stadia-valhalla' },
          })
        );
      })
    );

    const wps: Waypoint[] = [];
    for (let i = 0; i <= 20; i++) wps.push(makeWp(i));

    let latestSegs: RouteSegment[] = [];
    const engine = new RouteEngine({
      keys: KEYS,
      onSegments: (_id, segs) => {
        latestSegs = segs;
      },
      onComputed: () => {},
    });

    engine.setInputs('run', [{ id: 'main', waypoints: wps, prefs: {} }], {});
    await vi.advanceTimersByTimeAsync(100);
    expect(callNum).toBe(2); // chunk 1 failed with 429, chunk 2 still in flight

    // Resolve chunk 2 -> clears retryTimer and immediately pumps chunk 1 (callNum -> 3)
    const chunk2Legs = [
      makeValhallaLeg({ lon: wps[18]!.lng, lat: wps[18]!.lat }, { lon: wps[19]!.lng, lat: wps[19]!.lat }, true),
      makeValhallaLeg({ lon: wps[19]!.lng, lat: wps[19]!.lat }, { lon: wps[20]!.lng, lat: wps[20]!.lat }, true),
    ];
    resolveSlowSuccess(
      new Response(JSON.stringify({ trip: { legs: chunk2Legs } }), {
        status: 200,
        headers: { 'X-Wayline-Provider': 'stadia-valhalla' },
      })
    );
    await vi.advanceTimersByTimeAsync(50);
    expect(callNum).toBe(3);
    expect(latestSegs.every((s) => s.mode === 'trail')).toBe(true);

    // Advancing past the 1000ms stale retryTimer window must NOT trigger any extra request
    await vi.advanceTimersByTimeAsync(1500);
    expect(callNum).toBe(3);
    engine.dispose();
  });

  it('emits at most one transient failure toast on exhaustion and halts auto-retries until user edits (TLC SingleToastOnExhaustion)', async () => {
    let calls = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        calls++;
        return new Response('Rate limited', { status: 429 });
      })
    );

    const toasts: string[] = [];
    const routingStates: boolean[] = [];
    const engine = new RouteEngine({
      keys: KEYS,
      onSegments: (_id, _segs, routing) => routingStates.push(routing),
      onComputed: () => {},
      onTransientFailure: (msg) => toasts.push(msg),
    });

    const wps = [makeWp(0), makeWp(1)];
    engine.setInputs('run', [{ id: 'main', waypoints: wps, prefs: {} }], {});

    // Initial + 3 retries (1000ms, 2000ms, 4000ms) -> 4 total calls, then exhausted
    await vi.advanceTimersByTimeAsync(10_000);
    expect(calls).toBe(4);
    expect(toasts.length).toBe(1);
    expect(routingStates[routingStates.length - 1]).toBe(false);

    // Unrelated sharedCache update while exhausted must NOT re-trigger routing or emit another toast
    engine.setInputs('run', [{ id: 'main', waypoints: wps, prefs: {} }], {
      unrelated_key: {
        key: 'unrelated_key',
        fromId: 'x',
        toId: 'y',
        mode: 'manual',
        sport: 'run',
        coords: [
          [0, 0, 0],
          [0.001, 0.001, 0],
        ],
        distanceMeters: 100,
        ascentMeters: 0,
        descentMeters: 0,
        durationSeconds: 30,
        provider: 'manual',
        maneuvers: [],
      },
    });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(calls).toBe(4);
    expect(toasts.length).toBe(1);

    // Explicit user edit resets retryExhausted so routing resumes cleanly
    engine.setInputs('run', [{ id: 'main', waypoints: [makeWp(0), makeWp(1), makeWp(2)], prefs: {} }], {});
    await vi.advanceTimersByTimeAsync(100);
    expect(calls).toBeGreaterThan(4);
    engine.dispose();
  });

  it('stitches manual leg endpoints onto adjacent snapped trail legs within 75 m with stable identity', async () => {
    const wp0 = makeWp(0);
    const wp1 = makeWp(1);
    const wp2: Waypoint = { ...makeWp(2), modeFromPrev: 'manual' };
    const wp3 = makeWp(3);

    // Simulate Valhalla snapping wp1 ~35 m east and wp2 ~25 m north onto nearby paths
    const snappedWp1 = { lon: wp1.lng + 0.00037, lat: wp1.lat };
    const snappedWp2 = { lon: wp2.lng, lat: wp2.lat + 0.00022 };

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const body = JSON.parse(String(init?.body ?? '{}'));
        if (url === '/api/route') {
          const locs = body.locations as Array<{ lon: number; lat: number }>;
          const from = locs[0]!;
          const to = locs[1]!;
          const isLeg0 = Math.abs(from.lon - wp0.lng) < 1e-6;
          const leg = isLeg0
            ? makeValhallaLeg(from, snappedWp1, true)
            : makeValhallaLeg(snappedWp2, to, true);
          return new Response(JSON.stringify({ trip: { legs: [leg] } }), {
            status: 200,
            headers: { 'X-Wayline-Provider': 'stadia-valhalla' },
          });
        }
        if (url === '/api/elevation') {
          const shape = (body.shape as unknown[]) ?? [];
          return new Response(JSON.stringify({ height: shape.map(() => 28) }), { status: 200 });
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

    const wps = [wp0, wp1, wp2, wp3];
    engine.setInputs('run', [{ id: 'main', waypoints: wps, prefs: {} }], {});
    await vi.advanceTimersByTimeAsync(200);

    expect(latestSegs).toHaveLength(3);
    const seg0 = latestSegs[0]!;
    const seg1 = latestSegs[1]!;
    const seg2 = latestSegs[2]!;
    expect(seg0.mode).toBe('trail');
    expect(seg1.mode).toBe('manual');
    expect(seg2.mode).toBe('trail');

    const seg0End = seg0.coords[seg0.coords.length - 1]!;
    const seg1Start = seg1.coords[0]!;
    const seg1End = seg1.coords[seg1.coords.length - 1]!;
    const seg2Start = seg2.coords[0]!;

    // Zero floating gap at both Trail -> Manual and Manual -> Trail transitions
    expect(seg1Start[0]).toBeCloseTo(seg0End[0], 5);
    expect(seg1Start[1]).toBeCloseTo(seg0End[1], 5);
    expect(seg1End[0]).toBeCloseTo(seg2Start[0], 5);
    expect(seg1End[1]).toBeCloseTo(seg2Start[1], 5);

    // Re-running with identical inputs keeps memoized object identity stable
    engine.setInputs('run', [{ id: 'main', waypoints: wps, prefs: {} }], {});
    await vi.advanceTimersByTimeAsync(50);
    expect(latestSegs[1]).toBe(seg1);
    engine.dispose();
  });

  it('keeps the line of an imported exact leg when it meets a routed leg', async () => {
    const wp0 = makeWp(0);
    const wp1 = makeWp(1);
    const wp2: Waypoint = { ...makeWp(2), modeFromPrev: 'manual' };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        const from = JSON.parse(String(init?.body)).locations[0] as { lon: number; lat: number };
        // The routed leg ends ~20 m short of the waypoint, on the nearest path.
        const leg = makeValhallaLeg(from, { lon: wp1.lng, lat: wp1.lat + 0.0002 }, true);
        return Response.json({ trip: { legs: [leg] } });
      })
    );
    const bend: [number, number, number] = [(wp1.lng + wp2.lng) / 2, wp1.lat + 0.01, 30];
    const key = buildLegKey([wp0, wp1, wp2], 1, 'run');
    const exact: RouteSegment = {
      key, fromId: wp1.id, toId: wp2.id, mode: 'manual', sport: 'run',
      coords: [[wp1.lng, wp1.lat, 10], bend, [wp2.lng, wp2.lat, 10]],
      distanceMeters: 2500, ascentMeters: 20, descentMeters: 20, durationSeconds: 900,
      provider: 'manual', maneuvers: [],
    };
    let latest: RouteSegment[] = [];
    const engine = new RouteEngine({ keys: KEYS, onSegments: (_id, segs) => { latest = segs; }, onComputed: () => {} });
    engine.setInputs('run', [{ id: 'main', waypoints: [wp0, wp1, wp2], prefs: {} }], { [key]: exact });
    await vi.advanceTimersByTimeAsync(200);

    expect(latest[1]!.coords).toContainEqual(bend);
    expect(latest[1]!.coords[0]!.slice(0, 2)).toEqual(latest[0]!.coords.at(-1)!.slice(0, 2));
    expect(latest[1]!.distanceMeters).toBeGreaterThan(2500);
    expect(latest[1]!.distanceMeters).toBeLessThan(2530);
    engine.dispose();
  });

  it('does not stitch manual leg endpoints when adjacent trail snap exceeds 75 m', async () => {
    const wp0 = makeWp(0);
    const wp1 = makeWp(1);
    const wp2: Waypoint = { ...makeWp(2), modeFromPrev: 'manual' };

    // Simulate a ~125 m snap (beyond the 75 m stitch cap)
    const farSnappedWp1 = { lon: wp1.lng + 0.00135, lat: wp1.lat };

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const body = JSON.parse(String(init?.body ?? '{}'));
        if (url === '/api/route') {
          const locs = body.locations as Array<{ lon: number; lat: number }>;
          const leg = makeValhallaLeg(locs[0]!, farSnappedWp1, true);
          return new Response(JSON.stringify({ trip: { legs: [leg] } }), {
            status: 200,
            headers: { 'X-Wayline-Provider': 'stadia-valhalla' },
          });
        }
        if (url === '/api/elevation') {
          const shape = (body.shape as unknown[]) ?? [];
          return new Response(JSON.stringify({ height: shape.map(() => 20) }), { status: 200 });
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

    engine.setInputs('run', [{ id: 'main', waypoints: [wp0, wp1, wp2], prefs: {} }], {});
    await vi.advanceTimersByTimeAsync(200);

    expect(latestSegs).toHaveLength(2);
    const manualStart = latestSegs[1]!.coords[0]!;
    expect(manualStart[0]).toBeCloseTo(wp1.lng, 5);
    expect(manualStart[1]).toBeCloseTo(wp1.lat, 5);
    engine.dispose();
  });
});
