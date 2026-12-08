import type { ProPlanCode } from './entitlementRule';

/**
 * The thin seam between Wayline's billing endpoints and the merchant of record (plan A0, D1).
 * Polar is the only implementation (polar.ts). Everything a provider reports is normalised to
 * these shapes before it reaches the routes or the database.
 */

/** Statuses stored in public.subscriptions.status (see the migration's CHECK). */
export type SubscriptionStatus =
  | 'inactive'
  | 'active'
  | 'on_trial'
  | 'past_due'
  | 'paused'
  | 'cancelled'
  | 'expired'
  | 'unpaid';

/** One subscription snapshot, ready for public.apply_subscription_event(). */
export interface SubscriptionChange {
  providerSubscriptionId: string;
  providerCustomerId: string | null;
  providerProductId: string;
  planCode: ProPlanCode;
  status: SubscriptionStatus;
  renewsAt: string | null;
  endsAt: string | null;
  cancelAtPeriodEnd: boolean;
  /** Provider-side time of the event; the ordering key for the monotonic guard. */
  providerUpdatedAt: string;
}

export type ProviderEvent =
  | { kind: 'subscription'; eventType: string; userId: string; change: SubscriptionChange }
  /** The paying order was fully refunded: access for that subscription ends now. */
  | { kind: 'refund'; eventType: string; userId: string; providerSubscriptionId: string }
  /** Acknowledged and dropped (unhandled type, product outside the allow-list, no user id, ...). */
  | { kind: 'ignored'; eventType: string; reason: string };

export type WebhookVerification =
  | { ok: true; eventId: string }
  | { ok: false; reason: 'missing_headers' | 'stale_timestamp' | 'bad_signature' };

export interface CheckoutInput {
  userId: string;
  email?: string;
  /** Where the provider sends the customer after paying. */
  successUrl: string;
  /** Target of the provider's "back" button. */
  returnUrl: string;
}

/** `not_found`: the provider does not know the customer/subscription in this environment. */
export type ProviderResult<T> =
  | { ok: true; value: T }
  | { ok: false; reason: 'not_found' | 'provider_error'; status?: number };

export interface BillingProvider {
  readonly name: string;
  createCheckout(input: CheckoutInput): Promise<ProviderResult<{ url: string }>>;
  createPortalSession(input: { userId: string; returnUrl: string }): Promise<ProviderResult<{ url: string }>>;
  verifyWebhook(headers: Headers, rawBody: Uint8Array, nowMs: number): Promise<WebhookVerification>;
  parseEvent(payload: unknown): ProviderEvent;
  /**
   * Confirms with the provider's API (the environment this Worker is configured for) that the
   * subscription exists there, is for an allow-listed product and belongs to `userId`.
   */
  confirmSubscription(userId: string, providerSubscriptionId: string): Promise<ProviderResult<true>>;
  /** Ends the subscription at the provider now (after a refund). Already-ended counts as success. */
  revokeSubscription(providerSubscriptionId: string): Promise<ProviderResult<true>>;
}
