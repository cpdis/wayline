import { signedContent } from './webhookSignature';

/**
 * Test fixtures shaped from Polar's API reference (2026-10 and 2027-01 agree on these fields):
 * the Subscription and Order objects, and the `{ type, timestamp, data }` webhook envelope.
 */

export const USER_ID = '7d9f1c0e-3b52-4a6f-9c1d-2e8a4b6f0a11';
export const FOUNDING_PRODUCT = '11111111-1111-4111-8111-111111111111';
export const STANDARD_PRODUCT = '22222222-2222-4222-8222-222222222222';
export const OTHER_PRODUCT = '33333333-3333-4333-8333-333333333333';
export const SUBSCRIPTION_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
export const CUSTOMER_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
export const ORDER_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

export const PERIOD_START = '2026-12-08T03:00:00Z';
export const PERIOD_END = '2027-12-08T03:00:00Z';

type Json = Record<string, unknown>;

export function polarCustomer(overrides: Json = {}): Json {
  return {
    id: CUSTOMER_ID,
    created_at: '2026-12-08T02:59:00Z',
    modified_at: null,
    metadata: {},
    external_id: USER_ID,
    email: 'runner@example.com',
    email_verified: true,
    type: 'individual',
    name: null,
    billing_name: null,
    billing_address: { country: 'AU' },
    tax_id: null,
    locale: null,
    organization_id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
    default_payment_method_id: null,
    deleted_at: null,
    first_user_event_at: null,
    avatar_url: null,
    ...overrides,
  };
}

/** An active annual Founding member subscription, one minute after checkout. */
export function polarSubscription(overrides: Json = {}): Json {
  return {
    id: SUBSCRIPTION_ID,
    created_at: '2026-12-08T03:00:00Z',
    modified_at: '2026-12-08T03:00:05Z',
    amount: 999,
    currency: 'usd',
    recurring_interval: 'year',
    recurring_interval_count: 1,
    status: 'active',
    current_period_start: PERIOD_START,
    current_period_end: PERIOD_END,
    trial_start: null,
    trial_end: null,
    cancel_at_period_end: false,
    canceled_at: null,
    started_at: '2026-12-08T03:00:00Z',
    ends_at: null,
    ended_at: null,
    past_due_at: null,
    pause_at_period_end: false,
    paused_at: null,
    resumes_at: null,
    customer_id: CUSTOMER_ID,
    product_id: FOUNDING_PRODUCT,
    discount_id: null,
    checkout_id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
    customer_cancellation_reason: null,
    customer_cancellation_comment: null,
    metadata: { user_id: USER_ID },
    customer: polarCustomer(),
    product: { id: FOUNDING_PRODUCT, name: 'Wayline Pro (Founding member)' },
    discount: null,
    prices: [],
    meters: [],
    pending_update: null,
    units: null,
    seats: null,
    ...overrides,
  };
}

export function polarOrder(overrides: Json = {}): Json {
  return {
    id: ORDER_ID,
    created_at: '2026-12-08T03:00:00Z',
    modified_at: '2026-12-09T10:00:00Z',
    status: 'refunded',
    paid: true,
    subtotal_amount: 999,
    total_amount: 999,
    net_amount: 999,
    refunded_amount: 999,
    refunded_tax_amount: 0,
    billing_reason: 'subscription_create',
    subscription_id: SUBSCRIPTION_ID,
    product_id: FOUNDING_PRODUCT,
    customer_id: CUSTOMER_ID,
    checkout_id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
    metadata: { user_id: USER_ID },
    customer: polarCustomer(),
    subscription: polarSubscription({ customer: undefined, product: undefined }),
    ...overrides,
  };
}

export function polarEvent(type: string, data: Json, timestamp = '2026-12-08T03:00:06Z'): Json {
  return { type, timestamp, data };
}

/** A Standard Webhooks secret (`whsec_` + base64 of 24 random-looking bytes). */
export const WEBHOOK_SECRET = `whsec_${btoa('wayline-test-signing-key-01')}`;

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

async function hmac(key: Uint8Array<ArrayBuffer>, content: Uint8Array<ArrayBuffer>): Promise<string> {
  const cryptoKey = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return toBase64(new Uint8Array(await crypto.subtle.sign('HMAC', cryptoKey, content)));
}

/**
 * Signs like the sender does. `scheme: 'standard'` keys the HMAC with the base64-decoded secret
 * (Standard Webhooks); `'legacy'` with the UTF-8 bytes of the whole string (Polar before 2026-09-08).
 * Written independently of webhookKeyCandidates() so the tests do not verify the code with itself.
 */
export async function signWebhook(input: {
  secret: string;
  id: string;
  timestampSec: number;
  body: string;
  scheme?: 'standard' | 'legacy';
}): Promise<Headers> {
  const encoder = new TextEncoder();
  let key: Uint8Array<ArrayBuffer>;
  if (input.scheme === 'legacy') {
    key = encoder.encode(input.secret);
  } else {
    const binary = atob(input.secret.replace(/^whsec_/, ''));
    key = Uint8Array.from(binary, (c) => c.charCodeAt(0));
  }
  const timestamp = String(input.timestampSec);
  const signature = await hmac(key, signedContent(input.id, timestamp, encoder.encode(input.body)));
  return new Headers({
    'content-type': 'application/json',
    'webhook-id': input.id,
    'webhook-timestamp': timestamp,
    'webhook-signature': `v1,${signature}`,
  });
}
