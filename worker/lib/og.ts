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
    `${url.origin}/api/og/__cache/${encodeURIComponent(roomId)}/${encodeURIComponent(preview.updatedAt ?? 'none')}`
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

  const rendered = await renderRouteOgImage(preview, workerRenderer);
  if (rendered.status !== 200 || !cache) return rendered;

  const png = await rendered.arrayBuffer();
  ctx.waitUntil(
    cache
      .put(cacheKey, withHeaders(png, rendered, { 'Cache-Control': EDGE_CACHE_CONTROL }))
      .catch(() => undefined)
  );
  return withHeaders(png, rendered, { 'X-Wayline-Og-Cache': 'MISS' });
}
