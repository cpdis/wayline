import { readBytesCapped, readTextCapped } from '../../api/_body';
import { isValidRoomId } from '../../shared/roomId';
import type { Env } from '../env';
import {
  getAuthedUser,
  getEntitlements,
  invalidateEntitlements,
  lookupSubscription,
} from '../lib/auth';
import { guardApiRequest } from '../lib/guard';
import { adminRpc } from '../lib/supabaseAdmin';
import { entitlementsFromRow, isEntitled } from './entitlementRule';
import { createPolarProvider, readBillingConfig, type BillingConfig } from './polar';
import type { BillingProvider, ProviderEvent } from './provider';

/**
 * Billing and entitlement endpoints (Worker only; Vercel has none of these, so the SPA sees 404
 * there and hides its billing UI):
 *
 *   GET  /api/me/entitlements   the signed-in user's plan + the offer new checkouts get
 *   POST /api/billing/checkout  hosted checkout URL (or the portal when already subscribed)
 *   POST /api/billing/portal    pre-authenticated customer portal URL
 *   POST /api/billing/webhook   provider events → public.apply_subscription_event()
 *
 * All four answer 503 `{ code: 'billing_unconfigured' }` until billing is fully configured
 * (readBillingConfig).
 */

const MAX_WEBHOOK_BYTES = 512 * 1024;
const decoder = new TextDecoder();

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return Response.json(body, { status, headers: { 'Cache-Control': 'no-store', ...headers } });
}

function methodNotAllowed(allow: string): Response {
  return json({ error: 'Method not allowed' }, 405, { Allow: allow });
}

function signInRequired(config: BillingConfig): Response {
  // The offer rides along so a signed-out visitor can be shown the price before signing in.
  return json(
    { error: 'Sign in required', code: 'sign_in_required', activeOffer: config.activeOffer },
    401
  );
}

/** Where the customer lands after checkout or the portal: the app root or the room they were in. */
function returnUrlFor(request: Request, returnPath: unknown): string {
  const origin = new URL(request.url).origin;
  if (typeof returnPath === 'string') {
    const match = /^\/r\/([^/?#]+)\/?$/.exec(returnPath);
    if (match?.[1] && isValidRoomId(match[1])) return `${origin}/r/${match[1]}`;
  }
  return `${origin}/`;
}

async function readReturnPath(request: Request): Promise<unknown> {
  try {
    const text = await readTextCapped(request, 2_000);
    if (!text) return undefined;
    const body = JSON.parse(text) as { returnPath?: unknown } | null;
    return body?.returnPath;
  } catch {
    return undefined;
  }
}

async function handleEntitlements(request: Request, env: Env, config: BillingConfig): Promise<Response> {
  if (request.method !== 'GET') return methodNotAllowed('GET');
  const blocked = await guardApiRequest(request, 'me-entitlements', 60);
  if (blocked) return blocked;
  const user = await getAuthedUser(request, env);
  if (!user) return signInRequired(config);
  const fresh = new URL(request.url).searchParams.get('fresh') === '1';
  const entitlements = await getEntitlements(user.userId, env, { fresh });
  return json({
    ...entitlements,
    currentPeriodEnd: entitlements.renewsAt ?? entitlements.endsAt,
    activeOffer: config.activeOffer,
  });
}

async function handleCheckout(
  request: Request,
  env: Env,
  config: BillingConfig,
  provider: BillingProvider
): Promise<Response> {
  if (request.method !== 'POST') return methodNotAllowed('POST');
  const blocked = await guardApiRequest(request, 'billing-checkout', 20);
  if (blocked) return blocked;
  const user = await getAuthedUser(request, env);
  if (!user) return signInRequired(config);
  const returnUrl = returnUrlFor(request, await readReturnPath(request));

  // Unlike getEntitlements this must not fail open to "free": a second checkout for a subscriber
  // would charge them twice.
  const lookup = await lookupSubscription(user.userId, env, { fresh: true });
  if (!lookup.ok) {
    return json({ error: 'Could not check your current plan. Try again in a moment.' }, 503);
  }
  if (entitlementsFromRow(user.userId, lookup.row, Date.now()).isPro) {
    // Already entitled (A5.5), including cancelled-but-active: the portal is where to manage or
    // resume it.
    const portal = await provider.createPortalSession({ userId: user.userId, returnUrl });
    if (!portal.ok) {
      return json({ error: 'You already have Wayline Pro.', code: 'already_subscribed' }, 409);
    }
    return json({ portalUrl: portal.value.url, alreadySubscribed: true });
  }

  const checkout = await provider.createCheckout({
    userId: user.userId,
    email: user.email,
    // Polar substitutes {CHECKOUT_ID}; the braces must reach it unescaped.
    successUrl: `${returnUrl}?checkout=success&checkout_id={CHECKOUT_ID}`,
    returnUrl,
  });
  if (!checkout.ok) return json({ error: 'Could not start checkout. Try again in a moment.' }, 502);
  return json({ checkoutUrl: checkout.value.url });
}

async function handlePortal(
  request: Request,
  env: Env,
  config: BillingConfig,
  provider: BillingProvider
): Promise<Response> {
  if (request.method !== 'POST') return methodNotAllowed('POST');
  const blocked = await guardApiRequest(request, 'billing-portal', 20);
  if (blocked) return blocked;
  const user = await getAuthedUser(request, env);
  if (!user) return signInRequired(config);
  const returnUrl = returnUrlFor(request, await readReturnPath(request));
  const portal = await provider.createPortalSession({ userId: user.userId, returnUrl });
  if (!portal.ok) {
    return portal.reason === 'not_found'
      ? json({ error: 'No billing account found for this user.', code: 'no_customer' }, 404)
      : json({ error: 'Could not open the billing portal. Try again in a moment.' }, 502);
  }
  return json({ portalUrl: portal.value.url });
}

/** Runs public.apply_subscription_event; null when the call failed (the webhook then asks for a retry). */
async function applyEvent(
  env: Env,
  eventId: string,
  event: Exclude<ProviderEvent, { kind: 'ignored' }>
): Promise<string | null> {
  const change = event.kind === 'subscription' ? event.change : null;
  try {
    const res = await adminRpc(env, 'apply_subscription_event', {
      p_event_id: eventId,
      p_event_type: event.eventType,
      p_user_id: event.userId,
      p_provider: 'polar',
      p_provider_subscription_id: change?.providerSubscriptionId ?? (event.kind === 'refund' ? event.providerSubscriptionId : null),
      p_provider_customer_id: change?.providerCustomerId ?? null,
      p_provider_product_id: change?.providerProductId ?? null,
      p_plan_code: change?.planCode ?? null,
      p_status: change?.status ?? null,
      p_renews_at: change?.renewsAt ?? null,
      p_ends_at: change?.endsAt ?? null,
      p_cancel_at_period_end: change?.cancelAtPeriodEnd ?? false,
      p_provider_updated_at: change?.providerUpdatedAt ?? null,
      p_revoke: event.kind === 'refund',
    });
    if (!res) return null;
    if (!res.ok) {
      console.error('apply_subscription_event failed', res.status, (await res.text()).slice(0, 300));
      return null;
    }
    const result = (await res.json()) as unknown;
    return typeof result === 'string' ? result : null;
  } catch (err) {
    console.error('apply_subscription_event failed', err instanceof Error ? err.name : 'error');
    return null;
  }
}

async function handleWebhook(request: Request, env: Env, provider: BillingProvider): Promise<Response> {
  if (request.method !== 'POST') return methodNotAllowed('POST');
  // No origin guard (the caller is Polar's servers) and no rate limit (a 429 counts as a failed
  // delivery, and ten of those disable the endpoint). Nothing below does I/O before the signature
  // has been verified, and the body is capped.
  if (Number(request.headers.get('content-length') ?? '0') > MAX_WEBHOOK_BYTES) {
    return json({ error: 'Payload too large' }, 413);
  }
  const rawBody = await readBytesCapped(request, MAX_WEBHOOK_BYTES);
  if (rawBody === null) return json({ error: 'Payload too large' }, 413);

  const verification = await provider.verifyWebhook(request.headers, rawBody, Date.now());
  if (!verification.ok) {
    return json({ error: 'Invalid webhook signature', code: verification.reason }, 403);
  }
  const eventId = verification.eventId;

  let payload: unknown;
  try {
    payload = JSON.parse(decoder.decode(rawBody));
  } catch {
    return json({ error: 'Invalid JSON' }, 400);
  }

  const event = provider.parseEvent(payload);
  const done = (result: string, extra: Record<string, unknown> = {}): Response => {
    console.log(JSON.stringify({ msg: 'billing_webhook', eventId, type: event.eventType, result, ...extra }));
    return json({ received: true, result, ...extra });
  };
  // Unknown and irrelevant events are acknowledged so the provider does not retry them.
  if (event.kind === 'ignored') return done('ignored', { reason: event.reason });

  // Polar payloads carry no sandbox/test flag, and a webhook secret can be reused across
  // environments. So before an event may grant access (or a refund revokes a subscription), the
  // subscription must exist in the environment POLAR_SERVER names: a sandbox event fails here
  // when the Worker is configured for production, and vice versa.
  const wrongEnvironment = (): Response =>
    json(
      { error: 'Subscription not found in the configured Polar environment', code: 'wrong_environment' },
      403
    );
  const providerDown = (): Response => json({ error: 'Billing provider unavailable' }, 502);

  if (event.kind === 'subscription') {
    const { change } = event;
    const grantsAccess = isEntitled(
      { tier: 'pro', status: change.status, renews_at: change.renewsAt, ends_at: change.endsAt, revoked_at: null },
      Date.now()
    );
    if (grantsAccess) {
      const confirmed = await provider.confirmSubscription(event.userId, change.providerSubscriptionId);
      if (!confirmed.ok) return confirmed.reason === 'not_found' ? wrongEnvironment() : providerDown();
    }
  } else {
    // A refunded subscription is ended at the provider first, so it can never renew (and charge)
    // while Wayline keeps it revoked. Idempotent, so a retried delivery is safe.
    const revoked = await provider.revokeSubscription(event.providerSubscriptionId);
    if (!revoked.ok) return revoked.reason === 'not_found' ? wrongEnvironment() : providerDown();
  }

  const result = await applyEvent(env, eventId, event);
  // Non-2xx: Polar retries with backoff (up to 10 attempts), and the event is not recorded yet.
  if (result === null) return json({ error: 'Could not record the event' }, 500);
  invalidateEntitlements(event.userId);
  return done(result);
}

/** Handles the billing/entitlement routes; null for any other path. */
export async function handleBillingRequest(request: Request, env: Env): Promise<Response | null> {
  const pathname = new URL(request.url).pathname.replace(/\/+$/, '');
  if (
    pathname !== '/api/me/entitlements' &&
    pathname !== '/api/billing/checkout' &&
    pathname !== '/api/billing/portal' &&
    pathname !== '/api/billing/webhook'
  ) {
    return null;
  }

  const config = readBillingConfig(env);
  if (!config) {
    return json({ error: 'Billing is not configured', code: 'billing_unconfigured' }, 503);
  }
  const provider = createPolarProvider(config);

  switch (pathname) {
    case '/api/me/entitlements':
      return handleEntitlements(request, env, config);
    case '/api/billing/checkout':
      return handleCheckout(request, env, config, provider);
    case '/api/billing/portal':
      return handlePortal(request, env, config, provider);
    default:
      return handleWebhook(request, env, provider);
  }
}
