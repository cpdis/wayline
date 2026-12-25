/**
 * Shared origin, rate-limit, and error-sanitization guard for Wayline API endpoints.
 * Runs unchanged on Vercel Functions and on the Cloudflare Worker; the Worker injects its
 * platform pieces (trusted client-IP header, Rate Limiting bindings) via configureGuardPlatform.
 */

/** Structural match for the Cloudflare Workers Rate Limiting binding. */
export interface RateLimiterBinding {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

export interface GuardPlatform {
  /** Header carrying the edge-verified client IP (e.g. `cf-connecting-ip`). Unset on Vercel. */
  clientIpHeader?: string;
  /** Distributed limiters keyed by their per-minute limit. Missing limits use the in-memory limiter. */
  rateLimiters?: Partial<Record<number, RateLimiterBinding>>;
}

let platform: GuardPlatform = {};

/** Installs platform hooks for this isolate. Vercel never calls this and keeps the defaults. */
export function configureGuardPlatform(next: GuardPlatform): void {
  platform = next;
}

/** Retry-After for distributed limiters, which do not report time remaining (period is 60 s). */
const DISTRIBUTED_RETRY_AFTER_SEC = 60;

const ALLOWED_EXACT_ORIGINS = new Set([
  'https://wayline.run',
  'https://www.wayline.run',
]);

function isAllowedHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  if (h === 'wayline.run' || h === 'www.wayline.run') return true;
  if (h === 'localhost' || h === '127.0.0.1') return true;
  return false;
}

/**
 * A `*.workers.dev` or `*.vercel.app` page may call the deployment that served it (staging and
 * preview URLs), but only same-origin: anyone can register `wayline-anything.vercel.app` or a
 * `wayline.*.workers.dev` Worker, so those names prove nothing on their own.
 */
function isSameOriginWorkersDev(candidate: URL, request: Request): boolean {
  const host = candidate.hostname.toLowerCase();
  if (candidate.protocol !== 'https:' || !(host.endsWith('.workers.dev') || host.endsWith('.vercel.app'))) {
    return false;
  }
  try {
    const self = new URL(request.url);
    return self.protocol === 'https:' && self.host.toLowerCase() === candidate.host.toLowerCase();
  } catch {
    return false;
  }
}

export function isAllowedOrigin(request: Request): boolean {
  const origin = request.headers.get('origin');
  if (origin) {
    if (ALLOWED_EXACT_ORIGINS.has(origin)) return true;
    try {
      const parsed = new URL(origin);
      return isAllowedHost(parsed.hostname) || isSameOriginWorkersDev(parsed, request);
    } catch {
      return false;
    }
  }

  const referer = request.headers.get('referer');
  if (referer) {
    try {
      const parsed = new URL(referer);
      return isAllowedHost(parsed.hostname) || isSameOriginWorkersDev(parsed, request);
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

export function getClientIp(request: Request): string {
  if (platform.clientIpHeader) {
    const edgeIp = request.headers.get(platform.clientIpHeader)?.trim();
    if (edgeIp) return edgeIp;
  }
  const fwd = request.headers.get('x-forwarded-for');
  if (fwd) {
    const first = fwd.split(',')[0]?.trim();
    if (first) return first;
  }
  return request.headers.get('x-real-ip')?.trim() || 'unknown';
}

/**
 * The part of a client IP a limit is keyed on. IPv6 users get a whole /64 (one customer line),
 * so counting per address would let one host rotate through billions of keys.
 */
export function rateLimitSubject(ip: string): string {
  if (!ip.includes(':')) return ip;
  const [head = '', tail = ''] = ip.toLowerCase().split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const groups = ip.includes('::')
    ? [...left, ...Array<string>(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right]
    : left;
  if (groups.length < 4) return ip;
  return `${groups
    .slice(0, 4)
    .map((g) => g.replace(/^0+(?=.)/, ''))
    .join(':')}::/64`;
}

export async function checkRateLimit(
  request: Request,
  endpointKey: string,
  maxPerMinute: number
): Promise<{ allowed: boolean; retryAfterSec: number }> {
  const hasBrowserOrigin = Boolean(request.headers.get('origin') || request.headers.get('referer'));
  // Apply a stricter cap to unattributed non-browser scripts
  const effectiveLimit = hasBrowserOrigin ? maxPerMinute : Math.min(maxPerMinute, 20);
  const ip = rateLimitSubject(getClientIp(request));
  const key = `${endpointKey}:${ip}`;

  const limiter = platform.rateLimiters?.[effectiveLimit];
  if (limiter) {
    try {
      const { success } = await limiter.limit({ key });
      return { allowed: success, retryAfterSec: success ? 0 : DISTRIBUTED_RETRY_AFTER_SEC };
    } catch {
      // Binding unavailable: fall back to the per-isolate limiter below
    }
  }
  return checkMemoryRateLimit(key, effectiveLimit);
}

function checkMemoryRateLimit(
  key: string,
  effectiveLimit: number
): { allowed: boolean; retryAfterSec: number } {
  const now = Date.now();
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

export async function guardApiRequest(
  request: Request,
  endpointKey: string,
  maxPerMinute: number
): Promise<Response | null> {
  if (!isAllowedOrigin(request)) {
    return Response.json({ error: 'Forbidden origin' }, { status: 403 });
  }

  const rate = await checkRateLimit(request, endpointKey, maxPerMinute);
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
