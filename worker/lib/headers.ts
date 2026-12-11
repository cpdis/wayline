/**
 * SHA-256 of the colour-scheme script inlined in index.html's <head>. headers.test.ts recomputes
 * it from index.html, so editing that script without updating this hash fails the build.
 */
export const INLINE_THEME_SCRIPT_HASH = 'sha256-ptBZwjB8QWaSJUDuy2z1Loj27IhxKOhlFYgGftP1l8Q=';

/**
 * Scripts are locked to this origin (plus the one inline script by hash): that is the part that
 * stops injected markup from running code. Cloudflare Web Analytics injects its beacon from
 * static.cloudflareinsights.com, so that host is allowed too. Map tiles, Overpass, Supabase and the user's chosen
 * basemaps are many and configurable, so images and fetches stay open to any https origin.
 */
export const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  `script-src 'self' '${INLINE_THEME_SCRIPT_HASH}' https://static.cloudflareinsights.com`,
  "worker-src 'self' blob:",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' data: https://fonts.gstatic.com",
  "img-src 'self' data: blob: https:",
  "connect-src 'self' https: wss:",
  "frame-src 'none'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

/** Mirrors the global `headers` block in vercel.json; public/_headers applies the same to assets. */
export const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'Content-Security-Policy': CONTENT_SECURITY_POLICY,
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'geolocation=(self), camera=(), microphone=()',
};

/** Returns a response carrying the security headers (copying it when its headers are immutable). */
export function withSecurityHeaders(response: Response): Response {
  // WebSocket upgrades must be returned untouched.
  if (response.status === 101 || response.webSocket) return response;
  const missing = Object.entries(SECURITY_HEADERS).filter(([name]) => !response.headers.has(name));
  if (missing.length === 0) return response;
  const copy = new Response(response.body, response);
  for (const [name, value] of missing) copy.headers.set(name, value);
  return copy;
}
