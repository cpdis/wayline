import { describe, expect, it } from 'vitest';
import { entitlementsFromResponse, type BillingState } from './entitlements';
import { describePlan, FEATURE_PROMPTS, PRO_FEATURES } from './planCopy';

const offer = { planCode: 'founding_999', priceUsd: 9.99, label: 'Founding member', interval: 'year' };

const serverBody = (overrides: Record<string, unknown> = {}) => ({
  userId: '7d9f1c0e-3b52-4a6f-9c1d-2e8a4b6f0a11',
  tier: 'pro',
  isPro: true,
  planCode: 'founding_999',
  status: 'active',
  renewsAt: '2027-12-08T03:00:00.000Z',
  endsAt: null,
  cancelAtPeriodEnd: false,
  savedRouteLimit: null,
  currentPeriodEnd: '2027-12-08T03:00:00.000Z',
  activeOffer: offer,
  ...overrides,
});

describe('entitlementsFromResponse', () => {
  it('reads a Pro response', () => {
    expect(entitlementsFromResponse(200, serverBody(), true)).toEqual({
      loading: false,
      signedIn: true,
      isPro: true,
      planCode: 'founding_999',
      status: 'active',
      renewsAt: '2027-12-08T03:00:00.000Z',
      endsAt: null,
      cancelAtPeriodEnd: false,
      savedRouteLimit: null,
      billingAvailable: true,
      activeOffer: offer,
    });
  });

  it('reads a free response and keeps the server limit', () => {
    const state = entitlementsFromResponse(
      200,
      serverBody({ tier: 'free', isPro: false, planCode: 'free', status: 'inactive', renewsAt: null, savedRouteLimit: 10 }),
      true
    );
    expect(state).toMatchObject({ isPro: false, planCode: 'free', savedRouteLimit: 10, billingAvailable: true });
  });

  it('signed out (401 with the offer): free, billing available', () => {
    const state = entitlementsFromResponse(401, { error: 'Sign in required', code: 'sign_in_required', activeOffer: offer }, false);
    expect(state).toMatchObject({ signedIn: false, isPro: false, billingAvailable: true, activeOffer: offer, loading: false });
  });

  it.each([
    ['Vercel 404', 404, { error: 'Not found' }],
    ['unconfigured Worker 503', 503, { error: 'Billing is not configured', code: 'billing_unconfigured' }],
    ['SPA fallback HTML (no JSON)', 200, null],
    ['network error', 0, null],
    ['rate limited', 429, { error: 'Rate limit exceeded' }],
    ['a 401 that is not ours', 401, { message: 'Unauthorized' }],
    ['200 without an offer', 200, serverBody({ activeOffer: undefined })],
    ['200 with a malformed offer', 200, serverBody({ activeOffer: { planCode: 'gold', priceUsd: '9.99', label: 'x' } })],
    ['200 without isPro', 200, { activeOffer: offer }],
    ['500 with a Pro-looking body', 500, serverBody()],
  ])('%s: free, billing UI hidden', (_name, status, body) => {
    const state = entitlementsFromResponse(status, body, true);
    expect(state).toMatchObject({
      isPro: false,
      planCode: 'free',
      savedRouteLimit: 10,
      billingAvailable: false,
      activeOffer: null,
      loading: false,
      signedIn: true,
    });
  });

  it('never trusts a limit for a Pro user or an unknown plan code', () => {
    expect(entitlementsFromResponse(200, serverBody({ savedRouteLimit: 3 }), true).savedRouteLimit).toBeNull();
    expect(entitlementsFromResponse(200, serverBody({ planCode: 'gold' }), true).planCode).toBe('free');
  });
});

describe('describePlan', () => {
  const base: BillingState = {
    loading: false,
    signedIn: true,
    isPro: false,
    planCode: 'free',
    status: 'inactive',
    renewsAt: null,
    endsAt: null,
    cancelAtPeriodEnd: false,
    savedRouteLimit: 10,
    billingAvailable: true,
    activeOffer: { planCode: 'founding_999', priceUsd: 9.99, label: 'Founding member', interval: 'year' },
  };
  const pro: BillingState = {
    ...base,
    isPro: true,
    planCode: 'founding_999',
    status: 'active',
    renewsAt: '2027-12-08T03:00:00Z',
    savedRouteLimit: null,
  };

  it('signed out: asks to sign in', () => {
    expect(describePlan({ ...base, signedIn: false })).toMatchObject({ action: 'sign-in', actionLabel: 'Sign in to continue' });
  });

  it('free: offers the upgrade at the server-provided price', () => {
    const summary = describePlan(base);
    expect(summary).toMatchObject({ action: 'upgrade', actionLabel: 'Upgrade · $9.99 USD/year', badge: 'Free' });
    expect(summary.detail).toContain('Up to 10 routes');
    expect(summary.short).toBe('Free plan · sync up to 10 routes');
    const standard = describePlan({ ...base, activeOffer: { planCode: 'standard_1499', priceUsd: 14.99, label: 'Wayline Pro', interval: 'year' } });
    expect(standard.actionLabel).toBe('Upgrade · $14.99 USD/year');
  });

  it('active: renewal date and manage', () => {
    const summary = describePlan(pro);
    expect(summary).toMatchObject({ tone: 'ok', badge: 'Active', action: 'manage', actionLabel: 'Manage subscription', title: 'Wayline Pro · Founding member' });
    expect(summary.detail).toMatch(/^Renews on .*2027/);
    expect(summary.detail).toContain('Founding member price is kept');
    expect(summary.short).toMatch(/^Founding member · renews .*2027$/);
    expect(describePlan({ ...pro, planCode: 'standard_1499' }).detail).not.toContain('Founding');
  });

  it('cancelled but still active: says until when, and that nothing is deleted', () => {
    const summary = describePlan({ ...pro, status: 'cancelled', renewsAt: null, endsAt: '2027-12-08T03:00:00Z', cancelAtPeriodEnd: true });
    expect(summary).toMatchObject({ tone: 'warn', badge: 'Cancelled', action: 'manage' });
    expect(summary.detail).toMatch(/stays active until .*2027/);
    expect(summary.detail).toContain('Nothing is deleted');
  });

  it('past due inside the grace period: still Pro, asks for a payment method', () => {
    expect(describePlan({ ...pro, status: 'past_due' })).toMatchObject({
      tone: 'warn',
      badge: 'Payment due',
      action: 'manage',
      actionLabel: 'Update payment method',
    });
  });

  it('past due, unpaid or paused beyond grace: sends to the portal, not to a second checkout', () => {
    for (const status of ['past_due', 'unpaid', 'paused']) {
      const summary = describePlan({ ...base, planCode: 'founding_999', status });
      expect(summary.action).toBe('manage');
      expect(summary.detail).toContain('Nothing is deleted');
    }
  });

  it('lapsed: never destructive, offers to renew', () => {
    const summary = describePlan({ ...base, planCode: 'standard_1499', status: 'expired', endsAt: '2027-12-08T03:00:00Z' });
    expect(summary).toMatchObject({ badge: 'Ended', action: 'upgrade', actionLabel: 'Renew · $9.99 USD/year' });
    expect(summary.detail).toMatch(/It ended on .*2027/);
    expect(summary.detail).toContain('Nothing is deleted');
  });
});

describe('copy tables', () => {
  it('has a prompt for every Pro feature and lists what ships today first', () => {
    expect(Object.values(FEATURE_PROMPTS).every((text) => text.includes('Wayline Pro'))).toBe(true);
    const firstSoon = PRO_FEATURES.findIndex((f) => f.comingSoon);
    // Every wave has shipped, so nothing is "coming soon"; if that changes, they must come last.
    expect(firstSoon === -1 || firstSoon > 0).toBe(true);
    expect(firstSoon === -1 || PRO_FEATURES.slice(firstSoon).every((f) => f.comingSoon)).toBe(true);
  });

  it('"included now" is exactly what has shipped; later waves are on the way', () => {
    const included = PRO_FEATURES.filter((f) => !f.comingSoon).map((f) => f.text);
    expect(included).toHaveLength(10);
    expect(included.some((t) => /Garmin.*all your devices/.test(t))).toBe(true);
    expect(included.some((t) => /View-only.*locking/.test(t))).toBe(true);
    expect(included.some((t) => /Unlimited saved routes.*folders.*tags.*duplicate/.test(t))).toBe(true);
    expect(included.some((t) => /GPX, FIT and TCX import.*end of your route/.test(t))).toBe(true);
    const soon = PRO_FEATURES.filter((f) => f.comingSoon).map((f) => f.text).join(' | ');
    for (const shipped of ['overlay', 'colouring', 'pace', 'voting', 'heatmaps', 'loop']) expect(included.join(' | ')).toContain(shipped);
    expect(soon).toBe('');
    // Free for everyone: never sold as Pro.
    expect(PRO_FEATURES.some((f) => /distance marker|Send to Garmin$/i.test(f.text))).toBe(false);
  });
});
