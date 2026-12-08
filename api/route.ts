import { buildSanitizedValhalla400, guardApiRequest } from './_guard.js';

const STADIA_ROUTE_URL = 'https://api.stadiamaps.com/route/v1';
const FOSSGIS_ROUTE_URL = 'https://valhalla1.openstreetmap.de/route';
const MAX_BODY_BYTES = 32_000;
const MAX_LOCATIONS = 25;
const ALLOWED_COSTINGS = new Set(['pedestrian', 'bicycle', 'auto']);
const UPSTREAM_TIMEOUT_MS = 8_500;

interface RouteLocation {
  lat?: unknown;
  lon?: unknown;
}

export async function POST(request: Request): Promise<Response> {
  const blocked = await guardApiRequest(request, 'route', 90);
  if (blocked) return blocked;

  let rawBody: string;
  try {
    rawBody = await request.text();
    if (!rawBody || rawBody.length > MAX_BODY_BYTES) {
      return Response.json({ error: 'Invalid or oversized request body' }, { status: 400 });
    }
    const parsed = JSON.parse(rawBody) as {
      locations?: unknown;
      costing?: unknown;
    };
    if (
      !Array.isArray(parsed?.locations) ||
      parsed.locations.length < 2 ||
      parsed.locations.length > MAX_LOCATIONS
    ) {
      return Response.json(
        { error: `Between 2 and ${MAX_LOCATIONS} locations are required` },
        { status: 400 }
      );
    }
    for (const loc of parsed.locations as RouteLocation[]) {
      const lat = loc?.lat;
      const lon = loc?.lon;
      if (
        typeof lat !== 'number' ||
        typeof lon !== 'number' ||
        !Number.isFinite(lat) ||
        !Number.isFinite(lon) ||
        lat < -90 ||
        lat > 90 ||
        lon < -180 ||
        lon > 180
      ) {
        return Response.json({ error: 'Invalid location coordinates' }, { status: 400 });
      }
    }
    if (
      parsed.costing !== undefined &&
      (typeof parsed.costing !== 'string' || !ALLOWED_COSTINGS.has(parsed.costing))
    ) {
      return Response.json({ error: 'Unsupported costing model' }, { status: 400 });
    }
  } catch {
    return Response.json({ error: 'Malformed JSON body' }, { status: 400 });
  }

  const stadiaKey = (process.env.STADIA_API_KEY || '').trim();
  const targets: Array<{ url: string; headers: Record<string, string>; provider: string }> = [];

  if (stadiaKey) {
    targets.push({
      url: STADIA_ROUTE_URL,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Stadia-Auth ${stadiaKey}`,
      },
      provider: 'stadia-valhalla',
    });
  }
  targets.push({
    url: FOSSGIS_ROUTE_URL,
    headers: { 'Content-Type': 'application/json' },
    provider: 'public-valhalla',
  });

  let lastStatus = 502;

  for (const target of targets) {
    const t0 = performance.now();
    try {
      const upstream = await fetch(target.url, {
        method: 'POST',
        headers: target.headers,
        body: rawBody,
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      });

      const text = await upstream.text();
      const dur = (performance.now() - t0).toFixed(1);

      if (upstream.ok) {
        return new Response(text, {
          status: 200,
          headers: {
            'Content-Type': 'application/json',
            'X-Wayline-Provider': target.provider,
            'Server-Timing': `upstream;dur=${dur}`,
          },
        });
      }

      // Pass through Valhalla 400 (e.g. unroutable / disconnected location) with sanitized payload
      // without wasting a fallback call on the exact same OSM graph.
      if (upstream.status === 400) {
        return new Response(buildSanitizedValhalla400(text), {
          status: 400,
          headers: {
            'Content-Type': 'application/json',
            'X-Wayline-Provider': target.provider,
            'Server-Timing': `upstream;dur=${dur}`,
          },
        });
      }

      lastStatus = upstream.status === 429 ? 429 : 502;
    } catch {
      lastStatus = 504;
    }
  }

  return Response.json({ error: 'Routing upstream temporarily unavailable' }, { status: lastStatus });
}
