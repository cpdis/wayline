import type { Env } from '../env';

/**
 * Server-side identity and entitlement contract shared by billing, room access and Garmin sync.
 * STUB: the billing/entitlements work replaces the bodies; signatures are the contract.
 */
export interface AuthedUser {
  userId: string;
  email?: string;
}

export interface Entitlements {
  userId: string;
  tier: 'free' | 'pro';
  isPro: boolean;
  planCode: 'free' | 'founding_999' | 'standard_1499';
  status: string;
  renewsAt: string | null;
  endsAt: string | null;
  cancelAtPeriodEnd: boolean;
  savedRouteLimit: number | null;
}

export const FREE_SAVED_ROUTE_LIMIT = 10;

/** Verifies a Supabase access token (plan A5.7). Returns null for missing/invalid/expired tokens. */
export async function verifySupabaseJwt(_token: string, _env: Env): Promise<AuthedUser | null> {
  return null;
}

/** Reads `Authorization: Bearer <supabase jwt>`; null when absent or invalid. Never throws. */
export async function getAuthedUser(request: Request, env: Env): Promise<AuthedUser | null> {
  const header = request.headers.get('authorization') ?? '';
  const match = /^Bearer\s+(.+)$/i.exec(header);
  return match?.[1] ? verifySupabaseJwt(match[1], env) : null;
}

/** Server truth for a user's plan (plan A5.4). Fails closed to free on any error. */
export async function getEntitlements(userId: string, _env: Env): Promise<Entitlements> {
  return {
    userId,
    tier: 'free',
    isPro: false,
    planCode: 'free',
    status: 'inactive',
    renewsAt: null,
    endsAt: null,
    cancelAtPeriodEnd: false,
    savedRouteLimit: FREE_SAVED_ROUTE_LIMIT,
  };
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
