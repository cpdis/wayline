// Must stay the first import: patches globals that satori/standalone touches while it evaluates.
import { restoreSatoriShimGlobals } from './satoriHarfbuzzShim';
import { initWasm, Resvg } from '@resvg/resvg-wasm';
import resvgWasm from '@resvg/resvg-wasm/index_bg.wasm';
import inter500 from '@fontsource/inter/files/inter-latin-500-normal.woff';
import inter700 from '@fontsource/inter/files/inter-latin-700-normal.woff';
import inter800 from '@fontsource/inter/files/inter-latin-800-normal.woff';
import satori, { init as initSatori } from 'satori/standalone';
import yogaWasm from 'satori/layout.wasm';
import { OG_FALLBACK_IMAGE_URL, renderRouteOgImage, type OgFont, type OgRenderer } from '../../api/_ogImage';
import { fetchRoutePreview, ROOM_ID_RE } from '../../api/_previewStore';
import { checkRateLimit } from '../../api/_guard';
import { ogContentKey } from './ogCacheKey';

restoreSatoriShimGlobals();

// Worker renderer: satori/standalone + resvg-wasm, both initialised from statically imported wasm
// modules, and Inter bundled from @fontsource (no font fetch at render time). Never import
// api/og.ts here: it pulls in the native @resvg/resvg-js addon.

const FONTS: OgFont[] = [
  { name: 'Inter', data: inter500, weight: 500, style: 'normal' },
  { name: 'Inter', data: inter700, weight: 700, style: 'normal' },
  { name: 'Inter', data: inter800, weight: 800, style: 'normal' },
];

/** Rendered PNGs are immutable per (room, updated_at), so the edge copy can live for a week. */
const EDGE_CACHE_CONTROL = 'public, max-age=604800';

let wasmReady: Promise<void> | null = null;

function ensureWasm(): Promise<void> {
  if (!wasmReady) {
    wasmReady = Promise.all([initSatori(yogaWasm), initWasm(resvgWasm)])
      .then(() => undefined)
      .catch((err: unknown) => {
        wasmReady = null;
        throw err;
      });
  }
  return wasmReady;
}

const workerRenderer: OgRenderer = {
  loadFonts: async () => FONTS,
  renderSvg: async (tree, options) => {
    await ensureWasm();
    return satori(tree as Parameters<typeof satori>[0], options);
  },
  rasterize: async (svg, width) => {
    await ensureWasm();
    const resvg = new Resvg(svg, { fitTo: { mode: 'width', value: width } });
    try {
      const rendered = resvg.render();
      try {
        return new Uint8Array(rendered.asPng());
      } finally {
        rendered.free();
      }
    } finally {
      resvg.free();
    }
  },
};

/** `caches.default` where the Cache API exists; null elsewhere (tests, some local setups). */
function edgeCache(): Cache | null {
  try {
    return typeof caches !== 'undefined' && caches.default ? caches.default : null;
  } catch {
    return null;
  }
}

function withHeaders(body: BodyInit | null, source: Response, extra: Record<string, string>): Response {
  const headers = new Headers(source.headers);
  for (const [k, v] of Object.entries(extra)) headers.set(k, v);
  return new Response(body, { status: source.status, headers });
}

export async function handleOgRequest(request: Request, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(request.url);
  const roomId = (url.searchParams.get('room') || '').trim();
  if (!ROOM_ID_RE.test(roomId)) {
    return Response.redirect(OG_FALLBACK_IMAGE_URL, 302);
  }

  const preview = await fetchRoutePreview(roomId);
  if (!preview || !preview.encodedPath) {
    return Response.redirect(OG_FALLBACK_IMAGE_URL, 302);
  }

  const cache = edgeCache();
  const cacheKey = new Request(
    `${url.origin}/api/og/__cache/${encodeURIComponent(roomId)}/${await ogContentKey(preview)}`
  );

  if (cache) {
    const hit = await cache.match(cacheKey).catch(() => undefined);
    if (hit) {
      return withHeaders(hit.body, hit, {
        'Cache-Control': 'public, max-age=60, s-maxage=300, stale-while-revalidate=3600',
        'X-Wayline-Og-Cache': 'HIT',
      });
    }
  }

  // A miss is a paid Mapbox static map plus a satori + resvg render, so misses are rate limited per
  // IP (cache hits are not: link unfurlers share IPs and must keep getting cached images).
  const rate = await checkRateLimit(request, 'og-render', 60);
  if (!rate.allowed) {
    return new Response('Too many requests', {
      status: 429,
      headers: { 'Retry-After': String(rate.retryAfterSec || 60), 'Cache-Control': 'no-store' },
    });
  }

  // Concurrent misses for the same image in this isolate share one render.
  let pending = inFlight.get(cacheKey.url);
  if (!pending) {
    pending = renderOnce(preview, cache, cacheKey, ctx).finally(() => inFlight.delete(cacheKey.url));
    inFlight.set(cacheKey.url, pending);
  }
  const result = await pending;
  if (!result.png) return result.response.clone();
  return withHeaders(result.png, result.response, { 'X-Wayline-Og-Cache': 'MISS' });
}

const inFlight = new Map<string, Promise<{ response: Response; png: ArrayBuffer | null }>>();

async function renderOnce(
  preview: NonNullable<Awaited<ReturnType<typeof fetchRoutePreview>>>,
  cache: Cache | null,
  cacheKey: Request,
  ctx: ExecutionContext
): Promise<{ response: Response; png: ArrayBuffer | null }> {
  const rendered = await renderRouteOgImage(preview, workerRenderer);
  if (rendered.status !== 200) return { response: rendered, png: null };
  const png = await rendered.arrayBuffer();
  if (cache) {
    ctx.waitUntil(
      cache
        .put(cacheKey, withHeaders(png, rendered, { 'Cache-Control': EDGE_CACHE_CONTROL }))
        .catch(() => undefined)
    );
  }
  return { response: rendered, png };
}
