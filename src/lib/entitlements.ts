import { useSyncExternalStore } from 'react';
import { supabase } from './supabase';

/**
 * Client view of the signed-in user's plan. UI hint only: every Pro action is re-checked on the
 * server (worker/lib/auth.ts, and Postgres for saved routes).
 *
 * One module-level store backs every hook user: a single GET /api/me/entitlements is shared, and
 * re-issued when the Supabase session changes, when the window regains focus (at most once a
 * minute) and after returning from checkout.
 */
export interface ClientEntitlements {
  loading: boolean;
  signedIn: boolean;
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

export type ProFeature =
  | 'view-only-links'
  | 'route-library'
  | 'route-import'
  | 'garmin-sync'
  | 'poi-overlay'
  | 'route-coloring'
  | 'pace-card'
  | 'voting'
  | 'heatmaps'
  | 'loop-generator';

/** What a new checkout buys right now, from the server (POLAR_ACTIVE_PRODUCT_ID). */
export interface ActiveOffer {
  planCode: 'founding_999' | 'standard_1499';
  priceUsd: number;
  label: string;
  interval: 'year';
}

export interface BillingState extends ClientEntitlements {
  /**
   * Whether this host has billing at all. False until the first response, and for good where the
   * endpoint is missing or unconfigured (Vercel answers 404, an unconfigured Worker 503): every
   * piece of upgrade/plan UI must stay hidden then.
   */
  billingAvailable: boolean;
  activeOffer: ActiveOffer | null;
}

export const UPGRADE_EVENT = 'wayline:upgrade';
const ENTITLEMENTS_URL = '/api/me/entitlements';
const FOCUS_REFRESH_MIN_INTERVAL_MS = 60_000;

/** Current Supabase access token for `Authorization: Bearer`, or null when signed out. */
export async function getAccessToken(): Promise<string | null> {
  if (!supabase) return null;
  const { data } = await supabase.auth.getSession();
  return data.session?.access_token ?? null;
}

const FREE: Omit<BillingState, 'loading' | 'signedIn' | 'billingAvailable' | 'activeOffer'> = {
  isPro: false,
  planCode: 'free',
  status: 'inactive',
  renewsAt: null,
  endsAt: null,
  cancelAtPeriodEnd: false,
  savedRouteLimit: 10,
};

function initialState(): BillingState {
  // Without Supabase there is no account, so nothing to load and no billing.
  return { ...FREE, loading: supabase !== null, signedIn: false, billingAvailable: false, activeOffer: null };
}

function parseOffer(value: unknown): ActiveOffer | null {
  if (typeof value !== 'object' || value === null) return null;
  const offer = value as Record<string, unknown>;
  if (
    (offer.planCode !== 'founding_999' && offer.planCode !== 'standard_1499') ||
    typeof offer.priceUsd !== 'number' ||
    !Number.isFinite(offer.priceUsd) ||
    typeof offer.label !== 'string' ||
    !offer.label
  ) {
    return null;
  }
  return { planCode: offer.planCode, priceUsd: offer.priceUsd, label: offer.label, interval: 'year' };
}

const nullableString = (value: unknown): string | null => (typeof value === 'string' && value ? value : null);

/**
 * Turns an /api/me/entitlements response into client state. Anything that is not the Worker's
 * documented 200 or 401 JSON (404 on Vercel, 503 unconfigured, an HTML fallback page, a network
 * error passed as status 0) means "no billing on this host": free, with the billing UI hidden.
 */
export function entitlementsFromResponse(status: number, body: unknown, signedIn: boolean): BillingState {
  const unavailable: BillingState = {
    ...FREE,
    loading: false,
    signedIn,
    billingAvailable: false,
    activeOffer: null,
  };
  if (typeof body !== 'object' || body === null) return unavailable;
  const json = body as Record<string, unknown>;
  const activeOffer = parseOffer(json.activeOffer);
  if (!activeOffer) return unavailable;

  if (status === 401 && json.code === 'sign_in_required') {
    // Signed out, or a token the server no longer accepts: free, but billing exists here.
    return { ...unavailable, billingAvailable: true, activeOffer };
  }
  if (status !== 200 || typeof json.isPro !== 'boolean') return unavailable;

  const isPro = json.isPro;
  const planCode =
    json.planCode === 'founding_999' || json.planCode === 'standard_1499' ? json.planCode : 'free';
  return {
    loading: false,
    signedIn,
    isPro,
    planCode,
    status: typeof json.status === 'string' ? json.status : 'inactive',
    renewsAt: nullableString(json.renewsAt),
    endsAt: nullableString(json.endsAt),
    cancelAtPeriodEnd: json.cancelAtPeriodEnd === true,
    savedRouteLimit: isPro ? null : typeof json.savedRouteLimit === 'number' ? json.savedRouteLimit : 10,
    billingAvailable: true,
    activeOffer,
  };
}

// --- Store ---------------------------------------------------------------------------------------------

let state: BillingState = initialState();
const listeners = new Set<() => void>();
let started = false;
let inFlight: Promise<void> | null = null;
let inFlightFresh = false;
let generation = 0;
let lastFetchedAt = 0;

function setState(next: BillingState): void {
  state = next;
  for (const listener of listeners) listener();
}

async function fetchEntitlements(fresh: boolean): Promise<void> {
  const myGeneration = generation;
  let next: BillingState;
  let token: string | null = null;
  try {
    token = await getAccessToken();
    const res = await fetch(fresh ? `${ENTITLEMENTS_URL}?fresh=1` : ENTITLEMENTS_URL, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      cache: 'no-store',
    });
    const isJson = (res.headers.get('content-type') ?? '').includes('application/json');
    next = entitlementsFromResponse(res.status, isJson ? await res.json() : null, token !== null);
  } catch {
    next = entitlementsFromResponse(0, null, token !== null);
  }
  // The session changed while this was in flight: a newer request owns the result.
  if (myGeneration !== generation) return;
  lastFetchedAt = Date.now();
  setState(next);
}

/**
 * Re-reads the plan from the server. Concurrent callers share one request. `fresh` bypasses the
 * Worker's 30-second cache (use it right after checkout or the portal).
 */
export function refreshEntitlements(options: { fresh?: boolean } = {}): Promise<void> {
  if (!supabase || typeof window === 'undefined') return Promise.resolve();
  const fresh = options.fresh === true;
  if (inFlight && (inFlightFresh || !fresh)) return inFlight;
  const request: Promise<void> = (inFlight ? inFlight.then(() => fetchEntitlements(fresh)) : fetchEntitlements(fresh)).finally(
    () => {
      if (inFlight === request) inFlight = null;
    }
  );
  inFlight = request;
  inFlightFresh = fresh;
  return request;
}

function start(): void {
  if (started || !supabase || typeof window === 'undefined') return;
  started = true;

  // Fires INITIAL_SESSION once the stored session is restored, then on every sign-in/out and
  // token refresh. Only a change of user needs a new read.
  let lastUserId: string | null | undefined;
  supabase.auth.onAuthStateChange((_event, session) => {
    const userId = session?.user.id ?? null;
    if (userId === lastUserId) return;
    lastUserId = userId;
    generation += 1;
    inFlight = null;
    if (state.signedIn !== (userId !== null) || state.isPro) {
      // Never show the previous account's plan while the new one loads.
      setState({ ...state, ...FREE, signedIn: userId !== null, loading: true });
    }
    // Deferred: supabase-js holds its auth lock while this callback runs, and the fetch needs it.
    setTimeout(() => void refreshEntitlements(), 0);
  });

  // Safety net: if no auth event arrives (it normally does within a tick), read the plan anyway.
  setTimeout(() => {
    if (lastFetchedAt === 0 && !inFlight) void refreshEntitlements();
  }, 3_000);

  const onFocus = (): void => {
    if (document.visibilityState !== 'visible') return;
    // Hosts without billing are not asked again; the plan can only change where billing exists.
    if (!state.billingAvailable || Date.now() - lastFetchedAt < FOCUS_REFRESH_MIN_INTERVAL_MS) return;
    void refreshEntitlements();
  };
  window.addEventListener('focus', onFocus);
  document.addEventListener('visibilitychange', onFocus);
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  start();
  return () => {
    listeners.delete(listener);
  };
}

const getSnapshot = (): BillingState => state;

/** Store subscription for code outside React (and tests); starts the store like the hooks do. */
export const subscribeBilling = subscribe;

/** Plan plus whether this host has billing and what it sells. For billing UI. */
export function useBilling(): BillingState {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function useEntitlements(): ClientEntitlements {
  return useBilling();
}

/** The latest known state, for code outside React. */
export function getBillingState(): BillingState {
  return state;
}

/** Opens the upgrade prompt, naming the feature that triggered it. Safe to call from anywhere. */
export function openUpgrade(feature?: ProFeature): void {
  window.dispatchEvent(new CustomEvent(UPGRADE_EVENT, { detail: { feature } }));
}

// --- Checkout and portal -----------------------------------------------------------------------------

async function postBilling(path: '/api/billing/checkout' | '/api/billing/portal'): Promise<Record<string, unknown>> {
  const token = await getAccessToken();
  if (!token) throw new Error('Sign in to continue.');
  const res = await fetch(path, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    // The Worker only honours the app root or a /r/<room> path.
    body: JSON.stringify({ returnPath: window.location.pathname }),
  });
  let json: Record<string, unknown> = {};
  try {
    json = (await res.json()) as Record<string, unknown>;
  } catch {
    // Not JSON: handled as a failure below
  }
  if (!res.ok) {
    throw new Error(typeof json.error === 'string' ? json.error : 'Something went wrong. Please try again.');
  }
  return json;
}

function httpsUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  try {
    return new URL(value).protocol === 'https:' ? value : null;
  } catch {
    return null;
  }
}

/**
 * Sends the browser to the hosted checkout (or to the customer portal when the account already
 * has Pro). Resolves once navigation has started; rejects with a message fit for the user.
 */
export async function startCheckout(): Promise<void> {
  const json = await postBilling('/api/billing/checkout');
  const url = httpsUrl(json.checkoutUrl) ?? httpsUrl(json.portalUrl);
  if (!url) throw new Error('Could not start checkout. Please try again.');
  window.location.assign(url);
}

/** Sends the browser to the customer portal (payment method, invoices, cancel or resume). */
export async function openBillingPortal(): Promise<void> {
  const json = await postBilling('/api/billing/portal');
  const url = httpsUrl(json.portalUrl);
  if (!url) throw new Error('Could not open the billing portal. Please try again.');
  window.location.assign(url);
}

/**
 * True once when the page was opened by the checkout's success redirect
 * (`?checkout=success&checkout_id=…`); the parameters are removed from the address bar.
 */
export function consumeCheckoutReturn(): boolean {
  if (typeof window === 'undefined') return false;
  const url = new URL(window.location.href);
  if (url.searchParams.get('checkout') !== 'success') return false;
  url.searchParams.delete('checkout');
  url.searchParams.delete('checkout_id');
  // Dropped as well in case the provider adds a portal session token to the success URL: it is a
  // credential and has no business staying in the address bar or history.
  url.searchParams.delete('customer_session_token');
  window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`);
  return true;
}

/**
 * After checkout the webhook may land a few seconds after the redirect. Polls until the account
 * is Pro; false when it still is not after `timeoutMs`.
 */
export async function waitForPro(timeoutMs = 45_000, intervalMs = 2_500): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    await refreshEntitlements({ fresh: true });
    if (state.isPro) return true;
    if (Date.now() + intervalMs > deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}
