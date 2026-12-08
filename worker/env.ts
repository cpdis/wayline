/** Bindings and secrets available to the Wayline Worker. Extend here; keep alphabetical within groups. */
export interface Env {
  ASSETS: Fetcher;
  ROUTE_ROOMS: DurableObjectNamespace;

  /** Workers Rate Limiting bindings, one per per-minute limit used by api/_guard.ts (wrangler.jsonc). */
  RATE_LIMIT_20: RateLimit;
  RATE_LIMIT_30: RateLimit;
  RATE_LIMIT_60: RateLimit;
  RATE_LIMIT_90: RateLimit;
  RATE_LIMIT_120: RateLimit;

  ADMIN_TOKEN?: string;
  GARMIN_CLIENT_ID?: string;
  GARMIN_CLIENT_SECRET?: string;
  GARMIN_REDIRECT_URI?: string;
  GARMIN_TOKEN_SECRET?: string;
  LIVEBLOCKS_SECRET_KEY?: string;
  MAPBOX_TOKEN?: string;
  STADIA_API_KEY?: string;
  SUPABASE_PUBLISHABLE_KEY?: string;
  SUPABASE_URL?: string;
}
