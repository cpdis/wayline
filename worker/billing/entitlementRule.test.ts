import { describe, expect, it } from 'vitest';
import {
  entitlementsFromRow,
  FREE_SAVED_ROUTE_LIMIT,
  isEntitled,
  type SubscriptionRow,
} from './entitlementRule';

const NOW = Date.parse('2027-01-10T00:00:00Z');
const DAY = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;
const at = (offsetMs: number | null): string | null =>
  offsetMs === null ? null : new Date(NOW + offsetMs).toISOString();

/**
 * The same table as supabase/tests/billing.test.sql ("Entitlement rule table"), which runs it
 * against public.subscription_entitled(). Change both together.
 * [tier, status, renews_at offset, ends_at offset, refunded, expected]
 */
const RULE_TABLE: [string, string, number | null, number | null, boolean, boolean][] = [
  ['pro', 'active', 300 * DAY, null, false, true],
  ['pro', 'active', -2 * DAY, null, false, true], // inside the 3-day grace
  ['pro', 'active', -3 * DAY, null, false, false], // grace boundary is exclusive
  ['pro', 'active', -4 * DAY, null, false, false],
  ['pro', 'active', null, 30 * DAY, false, false], // no renewal date: fail closed
  ['pro', 'on_trial', 5 * DAY, null, false, true],
  ['pro', 'on_trial', -4 * DAY, null, false, false],
  ['pro', 'past_due', -1 * DAY, null, false, true],
  ['pro', 'past_due', -(2 * DAY + 23 * HOUR), null, false, true],
  ['pro', 'past_due', -(3 * DAY + HOUR), null, false, false],
  ['pro', 'cancelled', null, 20 * DAY, false, true], // cancelled, paid until ends_at
  ['pro', 'cancelled', 300 * DAY, -1000, false, false], // ends_at decides, not renews_at
  ['pro', 'cancelled', 300 * DAY, null, false, false],
  ['pro', 'paused', 300 * DAY, 300 * DAY, false, false],
  ['pro', 'unpaid', 300 * DAY, 300 * DAY, false, false],
  ['pro', 'expired', 300 * DAY, 300 * DAY, false, false],
  ['pro', 'inactive', 300 * DAY, 300 * DAY, false, false],
  ['pro', 'mystery', 300 * DAY, 300 * DAY, false, false], // unknown status
  ['free', 'active', 300 * DAY, null, false, false],
  ['pro', 'active', 300 * DAY, null, true, false], // refunded
  ['pro', 'cancelled', null, 20 * DAY, true, false],
];

function row(overrides: Partial<SubscriptionRow>): SubscriptionRow {
  return {
    tier: 'pro',
    plan_code: 'founding_999',
    status: 'active',
    renews_at: at(300 * DAY),
    ends_at: null,
    cancel_at_period_end: false,
    revoked_at: null,
    ...overrides,
  };
}

describe('isEntitled (plan A5.4)', () => {
  it.each(RULE_TABLE)(
    '%s / %s, renews %s, ends %s, refunded %s → %s',
    (tier, status, renews, ends, refunded, expected) => {
      const subscription = row({
        tier,
        status,
        renews_at: at(renews),
        ends_at: at(ends),
        revoked_at: refunded ? at(-HOUR) : null,
      });
      expect(isEntitled(subscription, NOW)).toBe(expected);
    }
  );

  it('fails closed on unparseable dates', () => {
    expect(isEntitled(row({ renews_at: 'not a date' }), NOW)).toBe(false);
    expect(isEntitled(row({ status: 'cancelled', ends_at: '' }), NOW)).toBe(false);
  });
});

describe('entitlementsFromRow', () => {
  const USER = '00000000-0000-4000-8000-00000000000a';

  it('is free with the saved-route cap when there is no row', () => {
    expect(entitlementsFromRow(USER, null, NOW)).toEqual({
      userId: USER,
      tier: 'free',
      isPro: false,
      planCode: 'free',
      status: 'inactive',
      renewsAt: null,
      endsAt: null,
      cancelAtPeriodEnd: false,
      savedRouteLimit: FREE_SAVED_ROUTE_LIMIT,
    });
  });

  it('is pro and unlimited for an active subscription', () => {
    const result = entitlementsFromRow(USER, row({}), NOW);
    expect(result).toMatchObject({ tier: 'pro', isPro: true, planCode: 'founding_999', savedRouteLimit: null });
    expect(result.renewsAt).toBe(at(300 * DAY));
  });

  it('keeps Pro for a cancelled subscription until it ends, and says so', () => {
    const result = entitlementsFromRow(
      USER,
      row({ status: 'cancelled', renews_at: null, ends_at: at(20 * DAY), cancel_at_period_end: true }),
      NOW
    );
    expect(result).toMatchObject({ isPro: true, status: 'cancelled', cancelAtPeriodEnd: true, endsAt: at(20 * DAY) });
  });

  it('describes a lapsed plan without granting it', () => {
    const result = entitlementsFromRow(
      USER,
      row({ plan_code: 'standard_1499', status: 'expired', renews_at: null, ends_at: at(-5 * DAY) }),
      NOW
    );
    expect(result).toMatchObject({
      tier: 'free',
      isPro: false,
      planCode: 'standard_1499',
      status: 'expired',
      savedRouteLimit: FREE_SAVED_ROUTE_LIMIT,
    });
  });

  it('reports a refunded subscription as expired', () => {
    const result = entitlementsFromRow(USER, row({ revoked_at: at(-HOUR) }), NOW);
    expect(result).toMatchObject({ isPro: false, tier: 'free', status: 'expired' });
  });

  it('never returns an unknown plan code', () => {
    expect(entitlementsFromRow(USER, row({ plan_code: 'gold' }), NOW).planCode).toBe('free');
  });
});
