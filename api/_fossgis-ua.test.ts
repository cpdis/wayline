import { afterEach, describe, expect, it, vi } from 'vitest';
import { POST as routePOST } from './route';
import { POST as elevationPOST } from './elevation';
import { configureFossgisGate, resetFossgisTurns } from './_fossgis';
import { OSM_USER_AGENT } from './_overpass';

let ip = 0;
function req(path: string, body: unknown): Request {
  ip += 1;
  return new Request(`https://wayline.run${path}`, {
    method: 'POST',
    headers: { Origin: 'https://wayline.run', 'X-Forwarded-For': `203.0.113.${ip % 250}` },
    body: JSON.stringify(body),
  });
}

const routeBody = {
  locations: [
    { lon: 115.8, lat: -31.9, type: 'break' },
    { lon: 115.81, lat: -31.91, type: 'break' },
  ],
  costing: 'pedestrian',
};
const elevationBody = { encoded_polyline: '_izlhA~rlgdF_{geC~ywl@', shape_format: 'polyline6', range: false };

afterEach(() => {
  configureFossgisGate(null);
  resetFossgisTurns();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function headersOf(init: RequestInit | undefined): Record<string, string> {
  return (init?.headers ?? {}) as Record<string, string>;
}

describe.each([
  ['/api/route', routePOST, routeBody, 'https://valhalla1.openstreetmap.de/route'],
  ['/api/elevation', elevationPOST, elevationBody, 'https://valhalla1.openstreetmap.de/height'],
] as const)('%s FOSSGIS fallback', (path, POST, body, fossgisUrl) => {
  it('identifies Wayline with a User-Agent when FOSSGIS is the only upstream', async () => {
    vi.stubEnv('STADIA_API_KEY', '');
    const fetchMock = vi.fn(async () => Response.json({ ok: true }));
    vi.stubGlobal('fetch', fetchMock);
    const res = await POST(req(path, body));
    expect(res.status).toBe(200);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(fossgisUrl);
    expect(headersOf(init)['User-Agent']).toBe(OSM_USER_AGENT);
  });

  it('sends the User-Agent on the fallback after Stadia fails, and keeps the key off FOSSGIS', async () => {
    vi.stubEnv('STADIA_API_KEY', 'test-key');
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response('quota', { status: 429 }))
      .mockResolvedValueOnce(Response.json({ ok: true }));
    vi.stubGlobal('fetch', fetchMock);
    const res = await POST(req(path, body));
    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [url, init] = fetchMock.mock.calls[1] as unknown as [string, RequestInit];
    expect(url).toBe(fossgisUrl);
    expect(headersOf(init)['User-Agent']).toBe(OSM_USER_AGENT);
    expect(headersOf(init)).not.toHaveProperty('Authorization');
  });

  it.each([
    ['the queue is full', async () => null],
    ['the site-wide gate fails', async () => Promise.reject(new Error('down'))],
  ])('stays off FOSSGIS when %s', async (_why, gate) => {
    configureFossgisGate(gate);
    vi.stubEnv('STADIA_API_KEY', 'test-key');
    const fetchMock = vi.fn(async () => new Response('quota', { status: 429 }));
    vi.stubGlobal('fetch', fetchMock);
    const res = await POST(req(path, body));
    expect(res.status).toBe(503);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('takes no turn while Stadia answers', async () => {
    const gate = vi.fn(async () => 0);
    configureFossgisGate(gate);
    vi.stubEnv('STADIA_API_KEY', 'test-key');
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ ok: true })));
    expect((await POST(req(path, body))).status).toBe(200);
    expect(gate).not.toHaveBeenCalled();
  });
});
