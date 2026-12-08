import { createRemoteJWKSet, decodeJwt, decodeProtectedHeader, jwtVerify } from 'jose';
import {
  entitlementsFromRow,
  freeEntitlements,
  SUBSCRIPTION_ROW_COLUMNS,
  type SubscriptionRow,
} from '../billing/entitlementRule';
import type { Env } from '../env';
import { adminRest, supabaseBaseUrl } from './supabaseAdmin';

/**
 * Server-side identity and entitlement contract shared by billing, room access and Garmin sync.
 */
export interface AuthedUser {
  userId: string;
  email?: string;
}

export interface Entitlements {
  userId: string;
  tier: 'free' | 'pro';
  /** The only field to gate on. */
  isPro: boolean;
  /** The current plan, or the last one for a lapsed subscription (then `isPro` is false). */
  planCode: 'free' | 'founding_999' | 'standard_1499';
  status: string;
  renewsAt: string | null;
  endsAt: string | null;
  cancelAtPeriodEnd: boolean;
  savedRouteLimit: number | null;
}

export { FREE_SAVED_ROUTE_LIMIT } from '../billing/entitlementRule';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value);
}

// --- Supabase JWT verification (plan A5.7) --------------------------------------------------------
//
// Supabase signs access tokens either with the project's asymmetric signing keys (ES256 or RS256,
// public keys at /auth/v1/.well-known/jwks.json) or, on projects still using the legacy JWT
// secret, with HS256. Asymmetric tokens are verified locally against the JWKS (cached per
// isolate by jose, which also refetches on an unknown `kid` for key rotation). HS256 tokens cannot
// be verified without the shared secret, so they are checked by asking Auth: GET /auth/v1/user
// with the publishable key returns the user only for a valid, unexpired token.

const ASYMMETRIC_ALGS = ['ES256', 'RS256'];
const SUPABASE_AUDIENCE = 'authenticated';
const MAX_TOKEN_LENGTH = 4096;
const AUTH_FETCH_TIMEOUT_MS = 5_000;

type RemoteJwks = ReturnType<typeof createRemoteJWKSet>;
const jwksByIssuer = new Map<string, RemoteJwks>();

function remoteJwks(issuer: string): RemoteJwks {
  let jwks = jwksByIssuer.get(issuer);
  if (!jwks) {
    jwks = createRemoteJWKSet(new URL(`${issuer}/.well-known/jwks.json`), {
      timeoutDuration: AUTH_FETCH_TIMEOUT_MS,
    });
    jwksByIssuer.set(issuer, jwks);
  }
  return jwks;
}

function userFromClaims(sub: unknown, email: unknown): AuthedUser | null {
  if (!isUuid(sub)) return null;
  const userId = sub.toLowerCase();
  return typeof email === 'string' && email ? { userId, email } : { userId };
}

/** Auth-server lookups for HS256 tokens, briefly cached so one page load is one round trip. */
const HS_CACHE_TTL_MS = 60_000;
const HS_CACHE_MAX = 500;
const hsCache = new Map<string, { user: AuthedUser; until: number }>();

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

async function verifyWithAuthServer(
  token: string,
  issuer: string,
  env: Env
): Promise<AuthedUser | null> {
  const publishableKey = (env.SUPABASE_PUBLISHABLE_KEY ?? '').trim();
  if (!publishableKey) return null;

  // Cheap local checks first (unverified claims: they only save a round trip, Auth decides).
  const claims = decodeJwt(token);
  const nowSec = Date.now() / 1000;
  const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (
    claims.iss !== issuer ||
    !audiences.includes(SUPABASE_AUDIENCE) ||
    typeof claims.exp !== 'number' ||
    claims.exp <= nowSec ||
    !isUuid(claims.sub)
  ) {
    return null;
  }

  const cacheKey = await sha256Hex(token);
  const cached = hsCache.get(cacheKey);
  if (cached && cached.until > Date.now()) return cached.user;

  const res = await fetch(`${issuer}/user`, {
    headers: { apikey: publishableKey, Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(AUTH_FETCH_TIMEOUT_MS),
  });
  if (!res.ok) return null;
  const body = (await res.json()) as { id?: unknown; aud?: unknown; email?: unknown };
  if (body.aud !== SUPABASE_AUDIENCE || body.id !== claims.sub) return null;
  const user = userFromClaims(body.id, body.email);
  if (!user) return null;

  if (hsCache.size >= HS_CACHE_MAX) hsCache.clear();
  hsCache.set(cacheKey, { user, until: Math.min(claims.exp * 1000, Date.now() + HS_CACHE_TTL_MS) });
  return user;
}

/**
 * Verifies a Supabase access token (plan A5.7): signature, `iss`, `aud === 'authenticated'` and
 * `exp`. Returns null for missing/invalid/expired tokens and on any failure. Never throws.
 */
export async function verifySupabaseJwt(token: string, env: Env): Promise<AuthedUser | null> {
  try {
    const base = supabaseBaseUrl(env);
    if (!base || typeof token !== 'string' || !token || token.length > MAX_TOKEN_LENGTH) {
      return null;
    }
    const issuer = `${base}/auth/v1`;
    const { alg } = decodeProtectedHeader(token);

    if (typeof alg === 'string' && ASYMMETRIC_ALGS.includes(alg)) {
      const { payload } = await jwtVerify(token, remoteJwks(issuer), {
        issuer,
        audience: SUPABASE_AUDIENCE,
        algorithms: ASYMMETRIC_ALGS,
        requiredClaims: ['exp', 'sub'],
      });
      return userFromClaims(payload.sub, payload.email);
    }
    if (alg === 'HS256') return await verifyWithAuthServer(token, issuer, env);
    return null;
  } catch {
    return null;
  }
}

/** Reads `Authorization: Bearer <supabase jwt>`; null when absent or invalid. Never throws. */
export async function getAuthedUser(request: Request, env: Env): Promise<AuthedUser | null> {
  const header = request.headers.get('authorization') ?? '';
  const match = /^Bearer\s+(.+)$/i.exec(header);
  return match?.[1] ? verifySupabaseJwt(match[1].trim(), env) : null;
}

// --- Entitlements (plan A5.4) ---------------------------------------------------------------------

/** Per-isolate cache of subscription rows. The rule is re-evaluated on every read, so a
 *  subscription that runs out inside the TTL still expires on time. */
const ENTITLEMENT_CACHE_TTL_MS = 30_000;
const ENTITLEMENT_CACHE_MAX = 1_000;
const subscriptionCache = new Map<string, { row: SubscriptionRow | null; until: number }>();

export type SubscriptionLookup =
  | { ok: true; row: SubscriptionRow | null }
  /** Supabase unconfigured, unreachable, or answered with an error. */
  | { ok: false };

/** Service-role read of the user's subscriptions row. For callers that must tell "free" from
 *  "could not find out" (checkout); everything else should use getEntitlements. */
export async function lookupSubscription(
  userId: string,
  env: Env,
  options: { fresh?: boolean } = {}
): Promise<SubscriptionLookup> {
  if (!isUuid(userId)) return { ok: false };
  const key = userId.toLowerCase();
  if (!options.fresh) {
    const cached = subscriptionCache.get(key);
    if (cached && cached.until > Date.now()) return { ok: true, row: cached.row };
  }
  try {
    const res = await adminRest(
      env,
      `subscriptions?select=${SUBSCRIPTION_ROW_COLUMNS}&user_id=eq.${key}&limit=1`
    );
    if (!res || !res.ok) return { ok: false };
    const rows = (await res.json()) as unknown;
    if (!Array.isArray(rows)) return { ok: false };
    const row = (rows[0] as SubscriptionRow | undefined) ?? null;
    if (subscriptionCache.size >= ENTITLEMENT_CACHE_MAX) subscriptionCache.clear();
    subscriptionCache.set(key, { row, until: Date.now() + ENTITLEMENT_CACHE_TTL_MS });
    return { ok: true, row };
  } catch {
    return { ok: false };
  }
}

/** Drops the cached row for a user in this isolate (other isolates catch up within 30 s). */
export function invalidateEntitlements(userId: string): void {
  subscriptionCache.delete(userId.toLowerCase());
}

/**
 * Server truth for a user's plan (plan A5.4). Fails closed to free on any error. Cached per
 * isolate for 30 s; pass `fresh` to bypass (e.g. right after checkout).
 */
export async function getEntitlements(
  userId: string,
  env: Env,
  options: { fresh?: boolean } = {}
): Promise<Entitlements> {
  const lookup = await lookupSubscription(userId, env, options);
  if (!lookup.ok) return freeEntitlements(userId);
  return entitlementsFromRow(userId, lookup.row, Date.now());
}

/** Returns the user and entitlements, or a 401/402 JSON Response to send as-is. */
export async function requireProUser(
  request: Request,
  env: Env
): Promise<{ user: AuthedUser; entitlements: Entitlements } | Response> {
  const user = await getAuthedUser(request, env);
  if (!user) return Response.json({ error: 'Sign in required' }, { status: 401 });
  const entitlements = await getEntitlements(user.userId, env);
  if (!entitlements.isPro) {
    return Response.json({ error: 'Wayline Pro required', code: 'pro_required' }, { status: 402 });
  }
  return { user, entitlements };
}
