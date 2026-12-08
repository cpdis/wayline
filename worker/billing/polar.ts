import type { Env } from '../env';
import { isUuid } from '../lib/auth';
import type { ProPlanCode } from './entitlementRule';
import type {
  BillingProvider,
  CheckoutInput,
  ProviderEvent,
  ProviderResult,
  SubscriptionChange,
  SubscriptionStatus,
} from './provider';
import { verifyWebhookSignature } from './webhookSignature';

/**
 * Polar (merchant of record) behind the BillingProvider seam. Plain fetch + Web Crypto: the
 * official SDK is not needed for four REST calls and would add its whole client to the bundle.
 *
 * Facts relied on, from https://polar.sh/docs read on 2026-12-08:
 *   - Base URLs: production https://api.polar.sh, sandbox https://sandbox-api.polar.sh. The two are
 *     separate environments with their own organisations, products, access tokens and webhook
 *     secrets. Payloads carry no "test mode" flag.
 *   - Auth: `Authorization: Bearer <organization access token>`; version pinned with the
 *     `Polar-Version: YYYY-MM` header (omitted means "Current"; an unknown/removed version is 404).
 *   - POST /v1/checkouts/ (scope checkouts:write): `products` (uuid[]), `external_customer_id`
 *     (our user id; links to or creates the Polar customer), `customer_email`, `metadata` ("copied
 *     to the resulting order and/or subscription"), `success_url` (may contain
 *     `checkout_id={CHECKOUT_ID}`), `return_url`. 201 with `url`.
 *   - POST /v1/customer-sessions/ (scope customer_sessions:write): `external_customer_id`,
 *     `return_url`. 201 with `customer_portal_url`, a pre-authenticated link valid for one hour:
 *     create it on click, never store or log it.
 *   - GET /v1/subscriptions/{id} (subscriptions:read); DELETE /v1/subscriptions/{id}
 *     (subscriptions:write) revokes, i.e. cancels immediately: 200, 403 already revoked, 404 not found.
 *   - Subscription object: `status` in incomplete | incomplete_expired | trialing | active |
 *     past_due | canceled | unpaid | paused; `current_period_start`, `current_period_end`,
 *     `trial_end`, `cancel_at_period_end`, `ends_at` ("when the subscription will end"),
 *     `ended_at` ("when the subscription ended"), `past_due_at`, `modified_at` (nullable),
 *     `product_id`, `customer_id`, `metadata`, `customer.external_id` (nullable).
 *   - Webhook body: `{ type, timestamp, data }`. Subscription events (created, updated, active,
 *     canceled, uncanceled, revoked, past_due, cycled, paused, resumed) carry the subscription.
 *     Cancel at period end: `updated` + `canceled` with status still `active` and
 *     `cancel_at_period_end: true`; at period end `updated` + `revoked` with status `canceled`.
 *     `subscription.cycled` starts the new period before the renewal payment is known.
 *   - order.refunded: "sent when an order is fully or partially refunded"; the order has `status`
 *     (… | refunded | partially_refunded), `subscription_id`, `product_id`, `metadata`,
 *     `customer.external_id`. Refunding an order does not end the subscription by itself.
 */

export const POLAR_API_VERSION = '2026-10';
const POLAR_API_BASES = {
  production: 'https://api.polar.sh',
  sandbox: 'https://sandbox-api.polar.sh',
} as const;
const POLAR_TIMEOUT_MS = 10_000;

export type PolarServer = keyof typeof POLAR_API_BASES;

export interface ActiveOffer {
  planCode: ProPlanCode;
  priceUsd: number;
  label: string;
  interval: 'year';
}

const OFFERS: Record<ProPlanCode, ActiveOffer> = {
  founding_999: { planCode: 'founding_999', priceUsd: 9.99, label: 'Founding Runner', interval: 'year' },
  standard_1499: { planCode: 'standard_1499', priceUsd: 14.99, label: 'Wayline Pro', interval: 'year' },
};

export interface BillingConfig {
  server: PolarServer;
  apiBase: string;
  accessToken: string;
  webhookSecret: string;
  /** Product new checkouts buy. */
  activeProductId: string;
  /** The allow-list: only these products grant Pro. */
  products: ReadonlyMap<string, ProPlanCode>;
  activeOffer: ActiveOffer;
}

function clean(value: string | undefined): string {
  return (value ?? '').trim();
}

function loopbackOverride(value: string): string | null {
  // POLAR_API_URL exists for local smoke tests against a mock; anything but loopback is ignored
  // so a stray value can never redirect production traffic (and the access token) elsewhere.
  try {
    const url = new URL(value);
    const local = url.hostname === '127.0.0.1' || url.hostname === 'localhost';
    return local ? url.origin : null;
  } catch {
    return null;
  }
}

/**
 * Billing configuration, or null when anything required is missing or inconsistent (the
 * endpoints then answer 503 and the SPA hides its billing UI). Required: Supabase service access,
 * POLAR_ACCESS_TOKEN, POLAR_WEBHOOK_SECRET, POLAR_SERVER (`sandbox` or `production`, no default),
 * and POLAR_ACTIVE_PRODUCT_ID equal to POLAR_FOUNDING_PRODUCT_ID or POLAR_STANDARD_PRODUCT_ID.
 */
export function readBillingConfig(env: Env): BillingConfig | null {
  const server = clean(env.POLAR_SERVER).toLowerCase();
  const accessToken = clean(env.POLAR_ACCESS_TOKEN);
  const webhookSecret = clean(env.POLAR_WEBHOOK_SECRET);
  const activeProductId = clean(env.POLAR_ACTIVE_PRODUCT_ID).toLowerCase();
  if (server !== 'sandbox' && server !== 'production') return null;
  if (!accessToken || !webhookSecret || !activeProductId) return null;
  if (!clean(env.SUPABASE_URL) || !clean(env.SUPABASE_SERVICE_ROLE_KEY)) return null;

  const products = new Map<string, ProPlanCode>();
  const founding = clean(env.POLAR_FOUNDING_PRODUCT_ID).toLowerCase();
  const standard = clean(env.POLAR_STANDARD_PRODUCT_ID).toLowerCase();
  if (founding) products.set(founding, 'founding_999');
  if (standard && standard !== founding) products.set(standard, 'standard_1499');
  const activePlan = products.get(activeProductId);
  if (!activePlan) return null;

  const override = clean(env.POLAR_API_URL);
  return {
    server,
    apiBase: (override && loopbackOverride(override)) || POLAR_API_BASES[server],
    accessToken,
    webhookSecret,
    activeProductId,
    products,
    activeOffer: OFFERS[activePlan],
  };
}

// --- Event mapping ---------------------------------------------------------------------------------

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function isoTime(value: unknown): string | null {
  if (typeof value !== 'string' || !value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/** Every subscription.* event whose `data` is the subscription object. */
const SUBSCRIPTION_EVENTS = new Set([
  'subscription.created',
  'subscription.updated',
  'subscription.active',
  'subscription.canceled',
  'subscription.uncanceled',
  'subscription.revoked',
  'subscription.past_due',
  'subscription.cycled',
  'subscription.paused',
  'subscription.resumed',
]);

/**
 * The Supabase user id, taken only from what we attached at checkout, never from the email:
 * `metadata.user_id` first (set by our server for the signed-in buyer of this very checkout, and
 * copied by Polar onto the subscription and order), then the customer's `external_id`. The
 * metadata wins when the two differ, which happens when Polar links the purchase to an older
 * customer record (for example an account that was deleted and recreated with the same email).
 * The first id found must be a UUID: a malformed one rejects the event, it does not fall through.
 */
function resolveUserId(...sources: (Json | null)[]): string | null {
  const candidates: unknown[] = [];
  for (const source of sources) {
    if (source && isObject(source.metadata)) candidates.push(source.metadata.user_id);
  }
  for (const source of sources) {
    if (source && isObject(source.customer)) candidates.push(source.customer.external_id);
  }
  const first = candidates.find((candidate) => candidate != null);
  return isUuid(first) ? first.toLowerCase() : null;
}

/**
 * Polar subscription → the dates and status the entitlement rule reads.
 *
 *   trialing / active                       → on_trial / active, renews at the period end
 *   … with cancel_at_period_end             → cancelled, access until ends_at (or the period end)
 *   past_due                                → past_due, anchored at past_due_at: Polar has already
 *                                             started the new period (subscription.cycled fires
 *                                             before the payment is known), so the period end would
 *                                             grant a whole unpaid year instead of 3 days of grace
 *   canceled, or any subscription.revoked   → expired, ended at ended_at
 *   unpaid / paused                         → same name, not entitled
 *   incomplete, incomplete_expired, unknown → inactive, not entitled
 */
export function mapPolarSubscription(
  subscription: Json,
  eventType: string,
  eventTime: string
): Pick<SubscriptionChange, 'status' | 'renewsAt' | 'endsAt' | 'cancelAtPeriodEnd'> {
  const polarStatus = text(subscription.status) ?? '';
  const periodStart = isoTime(subscription.current_period_start);
  const periodEnd = isoTime(subscription.current_period_end);
  const plannedEnd = isoTime(subscription.ends_at);
  const cancelAtPeriodEnd = subscription.cancel_at_period_end === true;

  if (eventType === 'subscription.revoked' || polarStatus === 'canceled') {
    return {
      status: 'expired',
      renewsAt: null,
      endsAt: isoTime(subscription.ended_at) ?? plannedEnd ?? eventTime,
      cancelAtPeriodEnd,
    };
  }

  if (polarStatus === 'active' || polarStatus === 'trialing') {
    const paidUntil =
      polarStatus === 'trialing' ? (isoTime(subscription.trial_end) ?? periodEnd) : periodEnd;
    if (cancelAtPeriodEnd) {
      return { status: 'cancelled', renewsAt: null, endsAt: plannedEnd ?? paidUntil, cancelAtPeriodEnd };
    }
    return {
      status: polarStatus === 'trialing' ? 'on_trial' : 'active',
      renewsAt: paidUntil,
      endsAt: null,
      cancelAtPeriodEnd,
    };
  }

  if (polarStatus === 'past_due') {
    return {
      status: 'past_due',
      renewsAt: isoTime(subscription.past_due_at) ?? periodStart ?? eventTime,
      endsAt: null,
      cancelAtPeriodEnd,
    };
  }

  const status: SubscriptionStatus =
    polarStatus === 'unpaid' ? 'unpaid' : polarStatus === 'paused' ? 'paused' : 'inactive';
  return { status, renewsAt: null, endsAt: plannedEnd, cancelAtPeriodEnd };
}

export function parsePolarEvent(payload: unknown, config: Pick<BillingConfig, 'products'>): ProviderEvent {
  const eventType = isObject(payload) ? (text(payload.type) ?? '') : '';
  const ignored = (reason: string): ProviderEvent => ({ kind: 'ignored', eventType, reason });
  if (!isObject(payload) || !eventType) return ignored('malformed');
  const data = payload.data;
  if (!isObject(data)) return ignored('malformed');

  if (SUBSCRIPTION_EVENTS.has(eventType)) {
    const providerSubscriptionId = text(data.id);
    const providerProductId = text(data.product_id)?.toLowerCase();
    if (!providerSubscriptionId || !providerProductId) return ignored('malformed');
    const planCode = config.products.get(providerProductId);
    if (!planCode) return ignored('product_not_allowed');
    const userId = resolveUserId(data);
    if (!userId) return ignored('no_user_id');
    // The event's own emission time orders events; the object's modified_at is the fallback.
    const providerUpdatedAt =
      isoTime(payload.timestamp) ?? isoTime(data.modified_at) ?? isoTime(data.created_at);
    if (!providerUpdatedAt) return ignored('no_timestamp');
    return {
      kind: 'subscription',
      eventType,
      userId,
      change: {
        providerSubscriptionId,
        providerCustomerId: text(data.customer_id),
        providerProductId,
        planCode,
        providerUpdatedAt,
        ...mapPolarSubscription(data, eventType, providerUpdatedAt),
      },
    };
  }

  if (eventType === 'order.refunded') {
    // Fired for partial refunds too; only a full refund takes Pro away.
    if (data.status !== 'refunded') return ignored('partial_refund');
    const providerSubscriptionId = text(data.subscription_id);
    if (!providerSubscriptionId) return ignored('not_a_subscription_order');
    const providerProductId = text(data.product_id)?.toLowerCase();
    if (!providerProductId || !config.products.has(providerProductId)) {
      return ignored('product_not_allowed');
    }
    const userId = resolveUserId(data, isObject(data.subscription) ? data.subscription : null);
    if (!userId) return ignored('no_user_id');
    return { kind: 'refund', eventType, userId, providerSubscriptionId };
  }

  return ignored('unhandled_type');
}

// --- API client ------------------------------------------------------------------------------------

async function polarFetch(
  config: BillingConfig,
  method: 'GET' | 'POST' | 'DELETE',
  path: string,
  body?: Json
): Promise<Response> {
  return fetch(`${config.apiBase}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${config.accessToken}`,
      Accept: 'application/json',
      'Polar-Version': POLAR_API_VERSION,
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(POLAR_TIMEOUT_MS),
  });
}

async function failure(res: Response, what: string): Promise<ProviderResult<never>> {
  // Status and Polar's error code only: bodies can echo customer details.
  let code = '';
  try {
    const parsed = (await res.json()) as { error?: unknown };
    if (typeof parsed.error === 'string') code = parsed.error.slice(0, 80);
  } catch {
    // Not JSON
  }
  console.error(`Polar ${what} failed`, res.status, code);
  return { ok: false, reason: res.status === 404 ? 'not_found' : 'provider_error', status: res.status };
}

async function attempt<T>(what: string, run: () => Promise<ProviderResult<T>>): Promise<ProviderResult<T>> {
  try {
    return await run();
  } catch (err) {
    console.error(`Polar ${what} failed`, err instanceof Error ? err.name : 'error');
    return { ok: false, reason: 'provider_error' };
  }
}

export function createPolarProvider(config: BillingConfig): BillingProvider {
  return {
    name: 'polar',

    createCheckout(input: CheckoutInput) {
      return attempt('checkout', async () => {
        const res = await polarFetch(config, 'POST', '/v1/checkouts/', {
          products: [config.activeProductId],
          external_customer_id: input.userId,
          ...(input.email ? { customer_email: input.email } : {}),
          metadata: { user_id: input.userId },
          success_url: input.successUrl,
          return_url: input.returnUrl,
        });
        if (!res.ok) return failure(res, 'checkout');
        const url = text(((await res.json()) as Json).url);
        return url ? { ok: true, value: { url } } : { ok: false, reason: 'provider_error' };
      });
    },

    createPortalSession(input) {
      return attempt('customer session', async () => {
        const res = await polarFetch(config, 'POST', '/v1/customer-sessions/', {
          external_customer_id: input.userId,
          return_url: input.returnUrl,
        });
        if (!res.ok) return failure(res, 'customer session');
        const url = text(((await res.json()) as Json).customer_portal_url);
        return url ? { ok: true, value: { url } } : { ok: false, reason: 'provider_error' };
      });
    },

    verifyWebhook(headers, rawBody, nowMs) {
      return verifyWebhookSignature({ secret: config.webhookSecret, headers, rawBody, nowMs });
    },

    parseEvent(payload) {
      return parsePolarEvent(payload, config);
    },

    confirmSubscription(userId, providerSubscriptionId) {
      return attempt('subscription lookup', async () => {
        const res = await polarFetch(
          config,
          'GET',
          `/v1/subscriptions/${encodeURIComponent(providerSubscriptionId)}`
        );
        if (!res.ok) return failure(res, 'subscription lookup');
        const subscription = (await res.json()) as unknown;
        const matches =
          isObject(subscription) &&
          subscription.id === providerSubscriptionId &&
          config.products.has((text(subscription.product_id) ?? '').toLowerCase()) &&
          resolveUserId(subscription) === userId;
        return matches ? { ok: true, value: true } : { ok: false, reason: 'not_found' };
      });
    },

    revokeSubscription(providerSubscriptionId) {
      return attempt('subscription revoke', async () => {
        const res = await polarFetch(
          config,
          'DELETE',
          `/v1/subscriptions/${encodeURIComponent(providerSubscriptionId)}`
        );
        if (res.ok) return { ok: true, value: true };
        if (res.status === 403) {
          // "This subscription is already revoked." (a 403 for a missing scope must still fail)
          const body = (await res.clone().json().catch(() => null)) as { error?: unknown } | null;
          if (body?.error === 'AlreadyCanceledSubscription') return { ok: true, value: true };
        }
        return failure(res, 'subscription revoke');
      });
    },
  };
}
