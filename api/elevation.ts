import { readTextCapped } from './_body.js';
import { takeFossgisTurn } from './_fossgis.js';
import { buildSanitizedValhalla400, guardApiRequest } from './_guard.js';
import { OSM_USER_AGENT } from './_overpass.js';

const STADIA_ELEVATION_URL = 'https://api.stadiamaps.com/elevation/v1';
const FOSSGIS_ELEVATION_URL = 'https://valhalla1.openstreetmap.de/height';
const MAX_BODY_BYTES = 32_000;
const MAX_SHAPE_POINTS = 250;
const MAX_POLYLINE_CHARS = 16_000;
const UPSTREAM_TIMEOUT_MS = 8_500;

export async function POST(request: Request): Promise<Response> {
  const blocked = await guardApiRequest(request, 'elevation', 60);
  if (blocked) return blocked;

  let upstreamBody: string;
  try {
    const declared = Number(request.headers.get('content-length') ?? '0');
    if (declared > MAX_BODY_BYTES) {
      return Response.json({ error: 'Invalid or oversized request body' }, { status: 413 });
    }
    const rawBody = await readTextCapped(request, MAX_BODY_BYTES);
    if (!rawBody || rawBody.length > MAX_BODY_BYTES) {
      return Response.json({ error: 'Invalid or oversized request body' }, { status: 400 });
    }
    const parsed = JSON.parse(rawBody) as {
      encoded_polyline?: unknown;
      shape?: unknown;
      shape_format?: unknown;
      range?: unknown;
    };
    const hasPolyline =
      typeof parsed?.encoded_polyline === 'string' &&
      parsed.encoded_polyline.length > 0 &&
      parsed.encoded_polyline.length <= MAX_POLYLINE_CHARS;
    const shape = Array.isArray(parsed?.shape)
      ? parsed.shape
          .slice(0, MAX_SHAPE_POINTS + 1)
          .map((p: unknown) =>
            p && typeof p === 'object' && Number.isFinite((p as { lat?: unknown }).lat) && Number.isFinite((p as { lon?: unknown }).lon)
              ? { lat: (p as { lat: number }).lat, lon: (p as { lon: number }).lon }
              : null
          )
      : null;
    const hasShape =
      shape !== null && shape.length > 0 && shape.length <= MAX_SHAPE_POINTS && shape.every((p) => p !== null);
    if (!hasPolyline && !hasShape) {
      return Response.json(
        { error: 'Valid encoded_polyline or bounded shape array is required' },
        { status: 400 }
      );
    }
    // Only the fields the app sends are forwarded on the paid key.
    upstreamBody = JSON.stringify({
      ...(hasPolyline ? { encoded_polyline: parsed.encoded_polyline } : { shape }),
      ...(parsed.shape_format === 'polyline6' || parsed.shape_format === 'polyline5'
        ? { shape_format: parsed.shape_format }
        : {}),
      ...(typeof parsed.range === 'boolean' ? { range: parsed.range } : {}),
    });
  } catch {
    return Response.json({ error: 'Malformed JSON body' }, { status: 400 });
  }

  const stadiaKey = (process.env.STADIA_API_KEY || '').trim();
  const targets: Array<{ url: string; headers: Record<string, string> }> = [];

  if (stadiaKey) {
    targets.push({
      url: STADIA_ELEVATION_URL,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Stadia-Auth ${stadiaKey}`,
      },
    });
  }
  targets.push({
    url: FOSSGIS_ELEVATION_URL,
    // FOSSGIS's usage policy requires an identifying User-Agent.
    headers: { 'Content-Type': 'application/json', 'User-Agent': OSM_USER_AGENT },
  });

  let lastStatus = 502;

  for (const target of targets) {
    if (target.url === FOSSGIS_ELEVATION_URL && !(await takeFossgisTurn())) {
      lastStatus = 503;
      continue;
    }
    const t0 = performance.now();
    try {
      const upstream = await fetch(target.url, {
        method: 'POST',
        headers: target.headers,
        body: upstreamBody,
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      });

      const text = await upstream.text();
      const dur = (performance.now() - t0).toFixed(1);
      if (upstream.ok) {
        return new Response(text, {
          status: 200,
          headers: {
            'Content-Type': 'application/json',
            'Server-Timing': `upstream;dur=${dur}`,
          },
        });
      }

      if (upstream.status === 400) {
        return new Response(buildSanitizedValhalla400(text), {
          status: 400,
          headers: {
            'Content-Type': 'application/json',
            'Server-Timing': `upstream;dur=${dur}`,
          },
        });
      }

      lastStatus = upstream.status === 429 ? 429 : 502;
    } catch {
      lastStatus = 504;
    }
  }

  return Response.json(
    { error: 'Elevation upstream temporarily unavailable' },
    { status: lastStatus }
  );
}
