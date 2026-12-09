import satori from 'satori';
import { Resvg } from '@resvg/resvg-js';
import {
  OG_FALLBACK_IMAGE_URL,
  renderRouteOgImage,
  type OgFont,
  type OgRenderer,
} from './_ogImage.js';
import { fetchRoutePreview, ROOM_ID_RE } from './_previewStore.js';

// Vercel (Node) renderer: default satori build + native resvg, fonts fetched at runtime.
// The Cloudflare Worker uses worker/lib/og.ts (satori/standalone + resvg-wasm + bundled fonts).

let cachedFontsPromise: Promise<OgFont[]> | null = null;

async function fetchInterFontWeight(weight: 500 | 700 | 800): Promise<OgFont | null> {
  // Mirror 1: Google Fonts TTF (satori supports TTF and WOFF, not WOFF2)
  try {
    const cssRes = await fetch(
      `https://fonts.googleapis.com/css2?family=Inter:wght@${weight}&display=swap`,
      {
        headers: { 'User-Agent': 'Mozilla/4.0 (compatible; MSIE 6.0; Windows NT 5.1)' },
        signal: AbortSignal.timeout(2_500),
      }
    );
    if (cssRes.ok) {
      const css = await cssRes.text();
      const match = css.match(/src:\s*url\(([^)]+)\)\s*format\('truetype'\)/i);
      const fontUrl = match?.[1]?.replace(/^['"]|['"]$/g, '');
      if (fontUrl) {
        const fontRes = await fetch(fontUrl, { signal: AbortSignal.timeout(2_500) });
        if (fontRes.ok) {
          return { name: 'Inter', data: await fontRes.arrayBuffer(), weight, style: 'normal' };
        }
      }
    }
  } catch {
    // Fall through to mirror 2
  }

  // Mirror 2: jsDelivr @fontsource/inter WOFF
  try {
    const res = await fetch(
      `https://cdn.jsdelivr.net/npm/@fontsource/inter@5.1.1/files/inter-latin-${weight}-normal.woff`,
      { signal: AbortSignal.timeout(2_500) }
    );
    if (res.ok) {
      return { name: 'Inter', data: await res.arrayBuffer(), weight, style: 'normal' };
    }
  } catch {
    // Ignore
  }
  return null;
}

function loadInterFonts(): Promise<OgFont[]> {
  if (!cachedFontsPromise) {
    cachedFontsPromise = Promise.all([
      fetchInterFontWeight(500),
      fetchInterFontWeight(700),
      fetchInterFontWeight(800),
    ])
      .then((list) => {
        const loaded = list.filter((f): f is OgFont => f !== null);
        if (loaded.length === 0) cachedFontsPromise = null;
        return loaded;
      })
      .catch(() => {
        cachedFontsPromise = null;
        return [];
      });
  }
  return cachedFontsPromise;
}

const vercelRenderer: OgRenderer = {
  loadFonts: loadInterFonts,
  renderSvg: (tree, options) => satori(tree as Parameters<typeof satori>[0], options),
  rasterize: (svg, width) => {
    const resvg = new Resvg(svg, { fitTo: { mode: 'width', value: width } });
    return new Uint8Array(resvg.render().asPng());
  },
};

export async function GET(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const roomId = (url.searchParams.get('room') || '').trim();
  if (!ROOM_ID_RE.test(roomId)) {
    return Response.redirect(OG_FALLBACK_IMAGE_URL, 302);
  }

  const preview = await fetchRoutePreview(roomId);
  if (!preview || !preview.encodedPath) {
    return Response.redirect(OG_FALLBACK_IMAGE_URL, 302);
  }

  return renderRouteOgImage(preview, vercelRenderer);
}
