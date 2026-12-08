import type { Entitlements } from '../lib/auth';

/**
 * The entitlement rule (plan A5.4), mirrored from public.subscription_entitled() in
 * supabase/migrations/20261208090100_subscriptions_billing.sql. Keep the two in step: both have
 * the same rule-table test (entitlementRule.test.ts, supabase/tests/billing.test.sql).
 *
 *   active / on_trial / past_due : Pro until renews_at + 3 days (grace for webhook lag and dunning)
 *   cancelled                    : Pro until ends_at
 *   paused / unpaid / expired / inactive / anything else, a missing date, or a refunded
 *   (revoked_at) subscription    : not Pro
 */
export const FREE_SAVED_ROUTE_LIMIT = 10;
export const RENEWAL_GRACE_MS = 3 * 24 * 60 * 60 * 1000;

export type PlanCode = 'free' | 'founding_999' | 'standard_1499';
export type ProPlanCode = Exclude<PlanCode, 'free'>;

/** The columns of public.subscriptions the rule reads (PostgREST JSON shape). */
export interface SubscriptionRow {
  tier: string;
  plan_code: string;
  status: string;
  renews_at: string | null;
  ends_at: string | null;
  cancel_at_period_end: boolean;
  revoked_at: string | null;
}

export const SUBSCRIPTION_ROW_COLUMNS =
  'tier,plan_code,status,renews_at,ends_at,cancel_at_period_end,revoked_at';

function parseTime(value: string | null | undefined): number | null {
  if (typeof value !== 'string' || !value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

export function isEntitled(
  row: Pick<SubscriptionRow, 'tier' | 'status' | 'renews_at' | 'ends_at' | 'revoked_at'>,
  nowMs: number
): boolean {
  if (row.tier !== 'pro' || row.revoked_at != null) return false;
  switch (row.status) {
    case 'active':
    case 'on_trial':
    case 'past_due': {
      const renewsAt = parseTime(row.renews_at);
      return renewsAt !== null && renewsAt + RENEWAL_GRACE_MS > nowMs;
    }
    case 'cancelled': {
      const endsAt = parseTime(row.ends_at);
      return endsAt !== null && endsAt > nowMs;
    }
    default:
      return false;
  }
}

function planCodeOf(value: string): PlanCode {
  return value === 'founding_999' || value === 'standard_1499' ? value : 'free';
}

export function freeEntitlements(userId: string): Entitlements {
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

/**
 * Entitlements for a subscriptions row (null: the user never subscribed). For a lapsed
 * subscription `isPro` is false and `tier` is 'free', while `planCode`, `status` and the dates
 * still describe the old plan so the UI can say what happened. Gate on `isPro`, never `planCode`.
 */
export function entitlementsFromRow(
  userId: string,
  row: SubscriptionRow | null,
  nowMs: number
): Entitlements {
  if (!row) return freeEntitlements(userId);
  const isPro = isEntitled(row, nowMs);
  // A refunded subscription reads as expired whatever the provider status still says.
  const status = row.revoked_at != null ? 'expired' : row.status;
  return {
    userId,
    tier: isPro ? 'pro' : 'free',
    isPro,
    planCode: planCodeOf(row.plan_code),
    status,
    renewsAt: row.renews_at,
    endsAt: row.ends_at,
    cancelAtPeriodEnd: row.cancel_at_period_end === true,
    savedRouteLimit: isPro ? null : FREE_SAVED_ROUTE_LIMIT,
  };
}
