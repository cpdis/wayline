import { buildSanitizedValhalla400, guardApiRequest } from './_guard.js';

const STADIA_ELEVATION_URL = 'https://api.stadiamaps.com/elevation/v1';
const FOSSGIS_ELEVATION_URL = 'https://valhalla1.openstreetmap.de/height';
const MAX_BODY_BYTES = 32_000;
const MAX_SHAPE_POINTS = 250;
const MAX_POLYLINE_CHARS = 16_000;
const UPSTREAM_TIMEOUT_MS = 8_500;

export async function POST(request: Request): Promise<Response> {
  const blocked = await guardApiRequest(request, 'elevation', 60);
  if (blocked) return blocked;

  let rawBody: string;
  try {
    rawBody = await request.text();
    if (!rawBody || rawBody.length > MAX_BODY_BYTES) {
      return Response.json({ error: 'Invalid or oversized request body' }, { status: 400 });
    }
    const parsed = JSON.parse(rawBody) as { encoded_polyline?: unknown; shape?: unknown };
    const hasPolyline =
      typeof parsed?.encoded_polyline === 'string' &&
      parsed.encoded_polyline.length > 0 &&
      parsed.encoded_polyline.length <= MAX_POLYLINE_CHARS;
    const hasShape =
      Array.isArray(parsed?.shape) &&
      parsed.shape.length > 0 &&
      parsed.shape.length <= MAX_SHAPE_POINTS;
    if (!hasPolyline && !hasShape) {
      return Response.json(
        { error: 'Valid encoded_polyline or bounded shape array is required' },
        { status: 400 }
      );
    }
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
    headers: { 'Content-Type': 'application/json' },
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
