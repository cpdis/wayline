import {
  escapeHtml,
  fetchRoutePreview,
  formatDistanceKm,
  formatDurationCompact,
  ROOM_ID_RE,
} from './_previewStore.js';

const CANONICAL_ORIGIN = 'https://wayline.run';
const DEFAULT_IMAGE = `${CANONICAL_ORIGIN}/og-image.jpg`;

let cachedIndexHtml: string | null = null;
let cachedIndexHtmlAt = 0;
const INDEX_CACHE_TTL_MS = 5 * 60_000;

/** Returns the built SPA `index.html` (with `<head>`), or null to fall back to standalone meta HTML. */
export type IndexHtmlLoader = (origin: string) => Promise<string | null>;

/** Vercel: fetch the deployed index.html over HTTP (cached per instance for five minutes). */
async function loadBaseIndexHtml(origin: string): Promise<string | null> {
  const now = Date.now();
  if (cachedIndexHtml && now - cachedIndexHtmlAt < INDEX_CACHE_TTL_MS) {
    return cachedIndexHtml;
  }

  try {
    const res = await fetch(`${origin}/index.html`, {
      headers: { Accept: 'text/html' },
      signal: AbortSignal.timeout(2_000),
    });
    if (!res.ok) return cachedIndexHtml;
    const html = await res.text();
    if (html.includes('<head>') && html.includes('</head>')) {
      cachedIndexHtml = html;
      cachedIndexHtmlAt = now;
      return html;
    }
  } catch {
    // Fall back to cached or minimal HTML below
  }
  return cachedIndexHtml;
}

function replaceMetaTag(html: string, attr: 'property' | 'name', key: string, content: string): string {
  const escaped = escapeHtml(content);
  const re = new RegExp(
    `<meta\\s+[^>]*${attr}=["']${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}["'][^>]*>`,
    'i'
  );
  const replacement = `<meta ${attr}="${key}" content="${escaped}" />`;
  if (re.test(html)) {
    // Replacer callbacks, never replacement strings: a title holding `$\`` or `$'` would otherwise
    // splice in the page around the match and grow the document on every pass.
    return html.replace(re, () => replacement);
  }
  return html.replace('</head>', () => `  ${replacement}\n  </head>`);
}

function buildStandaloneHtml(meta: {
  pageTitle: string;
  ogTitle: string;
  description: string;
  url: string;
  image: string;
  imageType: string;
  imageAlt: string;
}): string {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <title>${escapeHtml(meta.pageTitle)}</title>
    <meta name="description" content="${escapeHtml(meta.description)}" />
    <meta property="og:type" content="website" />
    <meta property="og:site_name" content="Wayline" />
    <meta property="og:url" content="${escapeHtml(meta.url)}" />
    <meta property="og:title" content="${escapeHtml(meta.ogTitle)}" />
    <meta property="og:description" content="${escapeHtml(meta.description)}" />
    <meta property="og:image" content="${escapeHtml(meta.image)}" />
    <meta property="og:image:secure_url" content="${escapeHtml(meta.image)}" />
    <meta property="og:image:type" content="${escapeHtml(meta.imageType)}" />
    <meta property="og:image:width" content="1200" />
    <meta property="og:image:height" content="630" />
    <meta property="og:image:alt" content="${escapeHtml(meta.imageAlt)}" />
    <meta name="twitter:card" content="summary_large_image" />
    <meta name="twitter:title" content="${escapeHtml(meta.ogTitle)}" />
    <meta name="twitter:description" content="${escapeHtml(meta.description)}" />
    <meta name="twitter:image" content="${escapeHtml(meta.image)}" />
    <meta name="twitter:image:alt" content="${escapeHtml(meta.imageAlt)}" />
  </head>
  <body></body>
</html>`;
}

export async function GET(request: Request): Promise<Response> {
  return renderRoomMeta(request, loadBaseIndexHtml);
}

/** Crawler-facing room page with route-specific Open Graph tags; the index.html source is injected. */
export async function renderRoomMeta(
  request: Request,
  loadIndexHtml: IndexHtmlLoader,
  /** The id the link was shared with, when it differs from the room's (a read-only view id). */
  publicId?: string
): Promise<Response> {
  const reqUrl = new URL(request.url);
  const roomId = (reqUrl.searchParams.get('room') || '').trim();
  const linkId = publicId ?? roomId;
  const origin =
    reqUrl.hostname === 'wayline.run' || reqUrl.hostname.endsWith('.vercel.app')
      ? reqUrl.origin
      : CANONICAL_ORIGIN;

  const [preview, baseHtml] = await Promise.all([
    ROOM_ID_RE.test(roomId) ? fetchRoutePreview(roomId) : Promise.resolve(null),
    loadIndexHtml(origin),
  ]);

  const canonicalUrl = ROOM_ID_RE.test(roomId)
    ? `${CANONICAL_ORIGIN}/r/${encodeURIComponent(linkId)}`
    : `${CANONICAL_ORIGIN}/`;

  let pageTitle = 'Wayline — Multiplayer Running & Cycling Route Studio';
  let ogTitle = pageTitle;
  let description = 'A collaborative, multiplayer route building experience.';
  let image = DEFAULT_IMAGE;
  let imageType = 'image/jpeg';
  let imageAlt =
    'Wayline multiplayer route studio showing a 5.0 km Subiaco loop with a Kings Park trails branch, live cursors, and elevation profile.';

  if (preview && preview.encodedPath) {
    const cleanTitle = preview.title || 'Shared Route';
    const sportNoun = preview.sport === 'bike' ? 'Cycling' : 'Running';
    const dist = formatDistanceKm(preview.distanceMeters);
    const ascent = `+${Math.round(preview.ascentMeters)} m`;
    const duration = preview.durationSeconds > 0 ? ` · ~${formatDurationCompact(preview.durationSeconds)}` : '';
    const variantSuffix =
      preview.variantCount > 1 ? ` · ${preview.variantCount} variants` : '';
    const version = preview.updatedAt ? Math.floor(Date.parse(preview.updatedAt) / 1000) || 1 : 1;

    pageTitle = `${cleanTitle} — Wayline`;
    ogTitle = `${cleanTitle} (${dist}) — Wayline`;
    description = `${dist} · ${ascent} climb${duration} · ${sportNoun}${variantSuffix} — Open & collaborate live on Wayline.`;
    image = `${CANONICAL_ORIGIN}/api/og?room=${encodeURIComponent(linkId)}&v=${version}`;
    imageType = 'image/png';
    imageAlt = `${cleanTitle}: ${dist} ${sportNoun.toLowerCase()} route with ${ascent} elevation gain mapped on Wayline.`;
  }

  let html: string;
  if (baseHtml) {
    const titleTag = `<title>${escapeHtml(pageTitle)}</title>`;
    html = baseHtml.replace(/<title>[\s\S]*?<\/title>/i, () => titleTag);
    html = replaceMetaTag(html, 'name', 'description', description);
    html = replaceMetaTag(html, 'property', 'og:url', canonicalUrl);
    html = replaceMetaTag(html, 'property', 'og:title', ogTitle);
    html = replaceMetaTag(html, 'property', 'og:description', description);
    html = replaceMetaTag(html, 'property', 'og:image', image);
    html = replaceMetaTag(html, 'property', 'og:image:secure_url', image);
    html = replaceMetaTag(html, 'property', 'og:image:type', imageType);
    html = replaceMetaTag(html, 'property', 'og:image:alt', imageAlt);
    html = replaceMetaTag(html, 'name', 'twitter:title', ogTitle);
    html = replaceMetaTag(html, 'name', 'twitter:description', description);
    html = replaceMetaTag(html, 'name', 'twitter:image', image);
    html = replaceMetaTag(html, 'name', 'twitter:image:alt', imageAlt);
  } else {
    html = buildStandaloneHtml({
      pageTitle,
      ogTitle,
      description,
      url: canonicalUrl,
      image,
      imageType,
      imageAlt,
    });
  }

  return new Response(html, {
    status: 200,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'public, max-age=30, s-maxage=60, stale-while-revalidate=300',
    },
  });
}
