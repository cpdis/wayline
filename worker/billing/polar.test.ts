import { describe, expect, it } from 'vitest';
import type { Env } from '../env';
import { isEntitled } from './entitlementRule';
import { parsePolarEvent, readBillingConfig } from './polar';
import type { ProviderEvent } from './provider';
import {
  CUSTOMER_ID,
  FOUNDING_PRODUCT,
  OTHER_PRODUCT,
  PERIOD_END,
  polarCustomer,
  polarEvent,
  polarOrder,
  polarSubscription,
  STANDARD_PRODUCT,
  SUBSCRIPTION_ID,
  USER_ID,
  WEBHOOK_SECRET,
} from './testFixtures';

const products = new Map([
  [FOUNDING_PRODUCT, 'founding_999' as const],
  [STANDARD_PRODUCT, 'standard_1499' as const],
]);
const parse = (payload: unknown): ProviderEvent => parsePolarEvent(payload, { products });
const iso = (value: string): string => new Date(value).toISOString();

function subscriptionChange(event: ProviderEvent) {
  if (event.kind !== 'subscription') throw new Error(`expected a subscription event, got ${JSON.stringify(event)}`);
  return event;
}

/** Whether the mapped change grants Pro at `now`, by the same rule the database uses. */
function grantsPro(event: ProviderEvent, now: string): boolean {
  const { change } = subscriptionChange(event);
  return isEntitled(
    { tier: 'pro', status: change.status, renews_at: change.renewsAt, ends_at: change.endsAt, revoked_at: null },
    Date.parse(now)
  );
}

describe('parsePolarEvent: subscription events → subscriptions row', () => {
  it('subscription.created (active after checkout)', () => {
    const event = parse(polarEvent('subscription.created', polarSubscription()));
    expect(event).toEqual({
      kind: 'subscription',
      eventType: 'subscription.created',
      userId: USER_ID,
      change: {
        providerSubscriptionId: SUBSCRIPTION_ID,
        providerCustomerId: CUSTOMER_ID,
        providerProductId: FOUNDING_PRODUCT,
        planCode: 'founding_999',
        status: 'active',
        renewsAt: iso(PERIOD_END),
        endsAt: null,
        cancelAtPeriodEnd: false,
        providerUpdatedAt: iso('2026-12-08T03:00:06Z'),
      },
    });
    expect(grantsPro(event, '2026-12-08T03:01:00Z')).toBe(true);
  });

  it('subscription.created while the first payment is incomplete grants nothing', () => {
    const event = parse(polarEvent('subscription.created', polarSubscription({ status: 'incomplete' })));
    expect(subscriptionChange(event).change).toMatchObject({ status: 'inactive', renewsAt: null });
    expect(grantsPro(event, '2026-12-08T03:01:00Z')).toBe(false);
  });

  it.each(['subscription.active', 'subscription.updated', 'subscription.resumed'])(
    '%s with an active subscription',
    (type) => {
      const event = parse(polarEvent(type, polarSubscription()));
      expect(subscriptionChange(event).change).toMatchObject({
        status: 'active',
        renewsAt: iso(PERIOD_END),
        endsAt: null,
        cancelAtPeriodEnd: false,
      });
    }
  );

  it('maps the Standard product to standard_1499', () => {
    const event = parse(polarEvent('subscription.active', polarSubscription({ product_id: STANDARD_PRODUCT })));
    expect(subscriptionChange(event).change).toMatchObject({
      planCode: 'standard_1499',
      providerProductId: STANDARD_PRODUCT,
    });
  });

  it('subscription.cycled moves the renewal date to the new period', () => {
    const event = parse(
      polarEvent(
        'subscription.cycled',
        polarSubscription({ current_period_start: PERIOD_END, current_period_end: '2028-12-08T03:00:00Z' }),
        '2027-12-08T03:00:01Z'
      )
    );
    expect(subscriptionChange(event).change).toMatchObject({
      status: 'active',
      renewsAt: iso('2028-12-08T03:00:00Z'),
      providerUpdatedAt: iso('2027-12-08T03:00:01Z'),
    });
  });

  it('trialing → on_trial until the trial ends', () => {
    const event = parse(
      polarEvent('subscription.updated', polarSubscription({ status: 'trialing', trial_end: '2026-12-15T03:00:00Z' }))
    );
    expect(subscriptionChange(event).change).toMatchObject({
      status: 'on_trial',
      renewsAt: iso('2026-12-15T03:00:00Z'),
      endsAt: null,
    });
  });

  it('subscription.canceled (at period end): still active at Polar, cancelled-until-ends_at here', () => {
    const canceled = polarSubscription({
      cancel_at_period_end: true,
      canceled_at: '2027-02-01T00:00:00Z',
      ends_at: PERIOD_END,
      customer_cancellation_reason: 'too_expensive',
    });
    for (const type of ['subscription.canceled', 'subscription.updated']) {
      const event = parse(polarEvent(type, canceled, '2027-02-01T00:00:01Z'));
      expect(subscriptionChange(event).change).toMatchObject({
        status: 'cancelled',
        renewsAt: null,
        endsAt: iso(PERIOD_END),
        cancelAtPeriodEnd: true,
      });
      expect(grantsPro(event, '2027-12-08T02:59:00Z')).toBe(true);
      expect(grantsPro(event, '2027-12-08T03:00:01Z')).toBe(false);
    }
  });

  it('falls back to the period end when a cancelled subscription has no ends_at', () => {
    const event = parse(polarEvent('subscription.canceled', polarSubscription({ cancel_at_period_end: true })));
    expect(subscriptionChange(event).change).toMatchObject({ status: 'cancelled', endsAt: iso(PERIOD_END) });
  });

  it('subscription.uncanceled restores renewal', () => {
    const event = parse(polarEvent('subscription.uncanceled', polarSubscription(), '2027-02-02T00:00:00Z'));
    expect(subscriptionChange(event).change).toMatchObject({
      status: 'active',
      renewsAt: iso(PERIOD_END),
      endsAt: null,
      cancelAtPeriodEnd: false,
    });
  });

  it('subscription.revoked → expired at ended_at', () => {
    const revoked = polarSubscription({
      status: 'canceled',
      cancel_at_period_end: true,
      ends_at: PERIOD_END,
      ended_at: PERIOD_END,
    });
    const event = parse(polarEvent('subscription.revoked', revoked, '2027-12-08T03:00:02Z'));
    expect(subscriptionChange(event).change).toMatchObject({
      status: 'expired',
      renewsAt: null,
      endsAt: iso(PERIOD_END),
    });
    expect(grantsPro(event, '2027-12-08T03:00:03Z')).toBe(false);
  });

  it('subscription.revoked always expires, whatever status the payload carries', () => {
    const event = parse(polarEvent('subscription.revoked', polarSubscription(), '2027-03-01T00:00:00Z'));
    expect(subscriptionChange(event).change).toMatchObject({
      status: 'expired',
      renewsAt: null,
      endsAt: iso('2027-03-01T00:00:00Z'),
    });
    expect(grantsPro(event, '2027-03-01T00:00:01Z')).toBe(false);
  });

  it('a canceled status in subscription.updated also expires', () => {
    const event = parse(
      polarEvent('subscription.updated', polarSubscription({ status: 'canceled', ended_at: '2027-03-01T00:00:00Z' }))
    );
    expect(subscriptionChange(event).change).toMatchObject({ status: 'expired', endsAt: iso('2027-03-01T00:00:00Z') });
  });

  it('subscription.past_due: 3 days of grace from the failed payment, not a free year', () => {
    // Polar has already cycled into the new period when the renewal payment fails.
    const pastDue = polarSubscription({
      status: 'past_due',
      current_period_start: PERIOD_END,
      current_period_end: '2028-12-08T03:00:00Z',
      past_due_at: '2027-12-08T03:05:00Z',
    });
    const event = parse(polarEvent('subscription.past_due', pastDue, '2027-12-08T03:05:01Z'));
    expect(subscriptionChange(event).change).toMatchObject({
      status: 'past_due',
      renewsAt: iso('2027-12-08T03:05:00Z'),
      endsAt: null,
    });
    expect(grantsPro(event, '2027-12-10T00:00:00Z')).toBe(true);
    expect(grantsPro(event, '2027-12-11T03:05:01Z')).toBe(false);
  });

  it('past_due without past_due_at anchors on the period start', () => {
    const event = parse(
      polarEvent(
        'subscription.past_due',
        polarSubscription({ status: 'past_due', current_period_start: PERIOD_END, current_period_end: '2028-12-08T03:00:00Z' })
      )
    );
    expect(subscriptionChange(event).change.renewsAt).toBe(iso(PERIOD_END));
  });

  it('subscription.paused, unpaid, incomplete_expired and unknown statuses are not entitled', () => {
    const cases: [string, string, string][] = [
      ['subscription.paused', 'paused', 'paused'],
      ['subscription.updated', 'unpaid', 'unpaid'],
      ['subscription.updated', 'incomplete_expired', 'inactive'],
      ['subscription.updated', 'some_future_status', 'inactive'],
    ];
    for (const [type, polarStatus, expected] of cases) {
      const event = parse(polarEvent(type, polarSubscription({ status: polarStatus })));
      expect(subscriptionChange(event).change).toMatchObject({ status: expected, renewsAt: null });
      expect(grantsPro(event, '2026-12-09T00:00:00Z')).toBe(false);
    }
  });

  it('a pause scheduled for the period end stays active until then', () => {
    const event = parse(polarEvent('subscription.updated', polarSubscription({ pause_at_period_end: true })));
    expect(subscriptionChange(event).change).toMatchObject({ status: 'active', renewsAt: iso(PERIOD_END) });
  });

  it('orders events by the envelope timestamp, falling back to modified_at then created_at', () => {
    const noEnvelopeTime = { type: 'subscription.updated', data: polarSubscription() };
    expect(subscriptionChange(parse(noEnvelopeTime)).change.providerUpdatedAt).toBe(iso('2026-12-08T03:00:05Z'));
    const neverModified = { type: 'subscription.updated', data: polarSubscription({ modified_at: null }) };
    expect(subscriptionChange(parse(neverModified)).change.providerUpdatedAt).toBe(iso('2026-12-08T03:00:00Z'));
    const noTimes = { type: 'subscription.updated', data: polarSubscription({ modified_at: null, created_at: null }) };
    expect(parse(noTimes)).toMatchObject({ kind: 'ignored', reason: 'no_timestamp' });
  });
});

describe('parsePolarEvent: product allow-list', () => {
  it('ignores subscriptions for products that are not Wayline Pro', () => {
    expect(parse(polarEvent('subscription.active', polarSubscription({ product_id: OTHER_PRODUCT })))).toEqual({
      kind: 'ignored',
      eventType: 'subscription.active',
      reason: 'product_not_allowed',
    });
  });

  it('ignores refunds of other products', () => {
    expect(parse(polarEvent('order.refunded', polarOrder({ product_id: OTHER_PRODUCT })))).toMatchObject({
      kind: 'ignored',
      reason: 'product_not_allowed',
    });
  });

  it('matches product ids case-insensitively', () => {
    const event = parse(polarEvent('subscription.active', polarSubscription({ product_id: FOUNDING_PRODUCT.toUpperCase() })));
    expect(subscriptionChange(event).change.planCode).toBe('founding_999');
  });
});

describe('parsePolarEvent: user resolution', () => {
  it('uses the customer external id when the metadata is missing', () => {
    const event = parse(polarEvent('subscription.active', polarSubscription({ metadata: {} })));
    expect(subscriptionChange(event).userId).toBe(USER_ID);
  });

  it('uses the metadata when the customer has no external id', () => {
    const event = parse(
      polarEvent('subscription.active', polarSubscription({ customer: polarCustomer({ external_id: null }) }))
    );
    expect(subscriptionChange(event).userId).toBe(USER_ID);
  });

  it('never resolves by email', () => {
    const anonymous = polarSubscription({ metadata: {}, customer: polarCustomer({ external_id: null }) });
    expect(parse(polarEvent('subscription.active', anonymous))).toMatchObject({ kind: 'ignored', reason: 'no_user_id' });
  });

  it('rejects ids that are not UUIDs', () => {
    for (const bad of ['1', 'runner@example.com', `${USER_ID}' or 1=1 --`, 42, { id: USER_ID }]) {
      const event = parse(
        polarEvent('subscription.active', polarSubscription({ metadata: { user_id: bad }, customer: polarCustomer({ external_id: null }) }))
      );
      expect(event).toMatchObject({ kind: 'ignored', reason: 'no_user_id' });
    }
  });

  it('prefers the checkout metadata when the customer record carries an older external id', () => {
    const buyer = '99999999-9999-4999-8999-999999999999';
    const event = parse(polarEvent('subscription.active', polarSubscription({ metadata: { user_id: buyer } })));
    expect(subscriptionChange(event).userId).toBe(buyer);
  });

  it('does not fall back to the customer when the metadata id is malformed', () => {
    const event = parse(polarEvent('subscription.active', polarSubscription({ metadata: { user_id: 'not-a-uuid' } })));
    expect(event).toMatchObject({ kind: 'ignored', reason: 'no_user_id' });
  });

  it('normalises the user id to lower case', () => {
    const event = parse(
      polarEvent(
        'subscription.active',
        polarSubscription({ metadata: { user_id: USER_ID.toUpperCase() }, customer: polarCustomer({ external_id: null }) })
      )
    );
    expect(subscriptionChange(event).userId).toBe(USER_ID);
  });
});

describe('parsePolarEvent: refunds and everything else', () => {
  it('order.refunded (full) revokes the subscription it paid for', () => {
    expect(parse(polarEvent('order.refunded', polarOrder(), '2026-12-09T10:00:01Z'))).toEqual({
      kind: 'refund',
      eventType: 'order.refunded',
      userId: USER_ID,
      providerSubscriptionId: SUBSCRIPTION_ID,
    });
  });

  it('resolves the user of a renewal order from its nested subscription', () => {
    const renewal = polarOrder({
      billing_reason: 'subscription_cycle',
      metadata: {},
      customer: polarCustomer({ external_id: null }),
    });
    expect(parse(polarEvent('order.refunded', renewal))).toMatchObject({ kind: 'refund', userId: USER_ID });
  });

  it('a partial refund does not revoke', () => {
    const partial = polarOrder({ status: 'partially_refunded', refunded_amount: 300 });
    expect(parse(polarEvent('order.refunded', partial))).toMatchObject({ kind: 'ignored', reason: 'partial_refund' });
  });

  it('a refunded one-off order is ignored', () => {
    expect(parse(polarEvent('order.refunded', polarOrder({ subscription_id: null, subscription: null })))).toMatchObject({
      kind: 'ignored',
      reason: 'not_a_subscription_order',
    });
  });

  it.each([
    'checkout.created',
    'checkout.updated',
    'customer.created',
    'customer.state_changed',
    'order.created',
    'order.paid',
    'order.updated',
    'refund.created',
    'refund.updated',
    'benefit_grant.created',
    'subscription.migrated',
    'product.updated',
    'organization.updated',
    'something.new',
  ])('ignores %s', (type) => {
    expect(parse(polarEvent(type, polarSubscription()))).toEqual({
      kind: 'ignored',
      eventType: type,
      reason: 'unhandled_type',
    });
  });

  it('ignores malformed payloads without throwing', () => {
    for (const payload of [null, 'text', 42, [], {}, { type: 'subscription.active' }, { type: 'subscription.active', data: [] }, { type: 7, data: {} }]) {
      expect(parse(payload)).toMatchObject({ kind: 'ignored', reason: 'malformed' });
    }
    expect(parse(polarEvent('subscription.active', { id: SUBSCRIPTION_ID }))).toMatchObject({ kind: 'ignored', reason: 'malformed' });
  });
});

describe('readBillingConfig', () => {
  const full = {
    SUPABASE_URL: 'https://project.supabase.co',
    SUPABASE_SERVICE_ROLE_KEY: 'service-role',
    POLAR_ACCESS_TOKEN: 'polar_oat_test',
    POLAR_WEBHOOK_SECRET: WEBHOOK_SECRET,
    POLAR_SERVER: 'sandbox',
    POLAR_ACTIVE_PRODUCT_ID: FOUNDING_PRODUCT,
    POLAR_FOUNDING_PRODUCT_ID: FOUNDING_PRODUCT,
    POLAR_STANDARD_PRODUCT_ID: STANDARD_PRODUCT,
  };
  const read = (overrides: Record<string, string | undefined> = {}) =>
    readBillingConfig({ ...full, ...overrides } as unknown as Env);

  it('reads a complete sandbox configuration', () => {
    const config = read();
    expect(config).toMatchObject({
      server: 'sandbox',
      apiBase: 'https://sandbox-api.polar.sh',
      activeProductId: FOUNDING_PRODUCT,
      activeOffer: { planCode: 'founding_999', priceUsd: 9.99, label: 'Founding Runner', interval: 'year' },
    });
    expect([...config!.products]).toEqual([
      [FOUNDING_PRODUCT, 'founding_999'],
      [STANDARD_PRODUCT, 'standard_1499'],
    ]);
  });

  it('uses the production API for POLAR_SERVER=production', () => {
    expect(read({ POLAR_SERVER: ' Production ' })?.apiBase).toBe('https://api.polar.sh');
  });

  it('switches the offer when the active product is the Standard one (no deploy needed)', () => {
    expect(read({ POLAR_ACTIVE_PRODUCT_ID: STANDARD_PRODUCT })?.activeOffer).toEqual({
      planCode: 'standard_1499',
      priceUsd: 14.99,
      label: 'Wayline Pro',
      interval: 'year',
    });
  });

  it.each([
    'SUPABASE_URL',
    'SUPABASE_SERVICE_ROLE_KEY',
    'POLAR_ACCESS_TOKEN',
    'POLAR_WEBHOOK_SECRET',
    'POLAR_SERVER',
    'POLAR_ACTIVE_PRODUCT_ID',
  ])('is unconfigured without %s', (name) => {
    expect(read({ [name]: undefined })).toBeNull();
    expect(read({ [name]: '  ' })).toBeNull();
  });

  it('is unconfigured for an unknown POLAR_SERVER', () => {
    expect(read({ POLAR_SERVER: 'test' })).toBeNull();
  });

  it('is unconfigured when the active product is not in the allow-list', () => {
    expect(read({ POLAR_ACTIVE_PRODUCT_ID: OTHER_PRODUCT })).toBeNull();
    expect(read({ POLAR_FOUNDING_PRODUCT_ID: undefined, POLAR_STANDARD_PRODUCT_ID: undefined })).toBeNull();
  });

  it('works with only one of the two products configured', () => {
    expect(read({ POLAR_STANDARD_PRODUCT_ID: undefined })?.products.size).toBe(1);
  });

  it('honours POLAR_API_URL only for loopback hosts', () => {
    expect(read({ POLAR_API_URL: 'http://127.0.0.1:8799' })?.apiBase).toBe('http://127.0.0.1:8799');
    expect(read({ POLAR_API_URL: 'http://localhost:8799/v1' })?.apiBase).toBe('http://localhost:8799');
    expect(read({ POLAR_API_URL: 'https://evil.example' })?.apiBase).toBe('https://sandbox-api.polar.sh');
    expect(read({ POLAR_API_URL: 'http://127.0.0.1.evil.example' })?.apiBase).toBe('https://sandbox-api.polar.sh');
    expect(read({ POLAR_API_URL: 'not a url' })?.apiBase).toBe('https://sandbox-api.polar.sh');
  });
});
