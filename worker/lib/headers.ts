/** Mirrors the global `headers` block in vercel.json; public/_headers applies the same to assets. */
export const SECURITY_HEADERS: Readonly<Record<string, string>> = {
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
