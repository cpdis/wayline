import { supabase } from './supabase';

/**
 * Client view of the signed-in user's plan. UI hint only: every Pro action is re-checked on the
 * server. STUB: the billing work replaces the bodies; the exports are the contract.
 */
export interface ClientEntitlements {
  loading: boolean;
  signedIn: boolean;
  isPro: boolean;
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

/** Current Supabase access token for `Authorization: Bearer`, or null when signed out. */
export async function getAccessToken(): Promise<string | null> {
  if (!supabase) return null;
  const { data } = await supabase.auth.getSession();
  return data.session?.access_token ?? null;
}

export function useEntitlements(): ClientEntitlements {
  return {
    loading: false,
    signedIn: false,
    isPro: false,
    planCode: 'free',
    status: 'inactive',
    renewsAt: null,
    endsAt: null,
    cancelAtPeriodEnd: false,
    savedRouteLimit: 10,
  };
}

/** Opens the upgrade prompt, naming the feature that triggered it. Safe to call from anywhere. */
export function openUpgrade(feature?: ProFeature): void {
  window.dispatchEvent(new CustomEvent('wayline:upgrade', { detail: { feature } }));
}
