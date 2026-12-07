/**
 * Shared origin, rate-limit, and error-sanitization guard for Wayline Vercel Functions.
 */

const ALLOWED_EXACT_ORIGINS = new Set([
  'https://wayline.run',
  'https://www.wayline.run',
]);

function isAllowedHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  if (h === 'wayline.run' || h === 'www.wayline.run') return true;
  if (h === 'localhost' || h === '127.0.0.1') return true;
  if (h.endsWith('.vercel.app') && h.startsWith('wayline')) return true;
  return false;
}

export function isAllowedOrigin(request: Request): boolean {
  const origin = request.headers.get('origin');
  if (origin) {
    if (ALLOWED_EXACT_ORIGINS.has(origin)) return true;
    try {
      const parsed = new URL(origin);
      return isAllowedHost(parsed.hostname);
    } catch {
      return false;
    }
  }

  const referer = request.headers.get('referer');
  if (referer) {
    try {
      const parsed = new URL(referer);
      return isAllowedHost(parsed.hostname);
    } catch {
      return false;
    }
  }

  // Allow direct non-browser probes without Origin/Referer under a stricter IP rate cap
  return true;
}

interface RateBucket {
  count: number;
  resetAt: number;
}

const buckets = new Map<string, RateBucket>();
const MAX_BUCKETS = 2000;

function getClientIp(request: Request): string {
  const fwd = request.headers.get('x-forwarded-for');
  if (fwd) {
    const first = fwd.split(',')[0]?.trim();
    if (first) return first;
  }
  return request.headers.get('x-real-ip')?.trim() || 'unknown';
}

export function checkRateLimit(
  request: Request,
  endpointKey: string,
  maxPerMinute: number
): { allowed: boolean; retryAfterSec: number } {
  const now = Date.now();
  const hasBrowserOrigin = Boolean(request.headers.get('origin') || request.headers.get('referer'));
  // Apply a stricter cap to unattributed non-browser scripts
  const effectiveLimit = hasBrowserOrigin ? maxPerMinute : Math.min(maxPerMinute, 20);
  const ip = getClientIp(request);
  const key = `${endpointKey}:${ip}`;

  let entry = buckets.get(key);
  if (!entry || now >= entry.resetAt) {
    if (buckets.size >= MAX_BUCKETS) {
      for (const [k, b] of buckets.entries()) {
        if (now >= b.resetAt) buckets.delete(k);
      }
      if (buckets.size >= MAX_BUCKETS) {
        const oldest = buckets.keys().next().value;
        if (oldest !== undefined) buckets.delete(oldest);
      }
    }
    entry = { count: 1, resetAt: now + 60_000 };
    buckets.set(key, entry);
    return { allowed: true, retryAfterSec: 0 };
  }

  if (entry.count >= effectiveLimit) {
    return {
      allowed: false,
      retryAfterSec: Math.max(1, Math.ceil((entry.resetAt - now) / 1000)),
    };
  }

  entry.count += 1;
  return { allowed: true, retryAfterSec: 0 };
}

export function guardApiRequest(
  request: Request,
  endpointKey: string,
  maxPerMinute: number
): Response | null {
  if (!isAllowedOrigin(request)) {
    return Response.json({ error: 'Forbidden origin' }, { status: 403 });
  }

  const rate = checkRateLimit(request, endpointKey, maxPerMinute);
  if (!rate.allowed) {
    return Response.json(
      { error: 'Rate limit exceeded — please wait a moment and try again.' },
      {
        status: 429,
        headers: { 'Retry-After': String(rate.retryAfterSec) },
      }
    );
  }

  return null;
}

/**
 * Extracts only a safe numeric error_code from a Valhalla 400 JSON body without
 * ever reflecting raw upstream text (or any secret query parameters) to clients.
 */
export function buildSanitizedValhalla400(rawText: string): string {
  let errorCode: number | undefined;
  try {
    const parsed = JSON.parse(rawText) as { error_code?: unknown };
    if (typeof parsed?.error_code === 'number' && Number.isFinite(parsed.error_code)) {
      errorCode = parsed.error_code;
    }
  } catch {
    // Ignore non-JSON error text
  }
  return JSON.stringify(
    errorCode !== undefined
      ? { error: 'No routable path found for the requested coordinates.', error_code: errorCode }
      : { error: 'Invalid routing request or unroutable coordinates.' }
  );
}
