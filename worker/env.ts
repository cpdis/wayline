/** Bindings and secrets available to the Wayline Worker. Extend here; keep alphabetical within groups. */
export interface Env {
  ASSETS: Fetcher;
  /** Profile photos (worker/avatar). Optional so a Worker without the bucket answers 503, not 500. */
  AVATARS?: R2Bucket;
  ROUTE_ROOMS: DurableObjectNamespace;

  /** Workers Rate Limiting bindings, one per per-minute limit used by api/_guard.ts (wrangler.jsonc). */
  RATE_LIMIT_20: RateLimit;
  RATE_LIMIT_30: RateLimit;
  RATE_LIMIT_60: RateLimit;
  RATE_LIMIT_90: RateLimit;
  RATE_LIMIT_120: RateLimit;

  ADMIN_TOKEN?: string;
  /** "1" or "true" turns on Garmin Activity API auto-sync for heatmaps (worker/heatmap). Default off. */
  GARMIN_ACTIVITY_SYNC_ENABLED?: string;
  GARMIN_CLIENT_ID?: string;
  GARMIN_CLIENT_SECRET?: string;
  GARMIN_REDIRECT_URI?: string;
  GARMIN_TOKEN_SECRET?: string;
  /** Address search on import (worker/geocode). Unset: search is unavailable, map picking still works. */
  GEOAPIFY_API_KEY?: string;
  LIVEBLOCKS_SECRET_KEY?: string;
  MAPBOX_TOKEN?: string;
  /** The owner page is at /<this>: 20 to 64 of a-z and 0-9 (worker/visits). Empty: no such page. */
  OWNER_PAGE_KEY?: string;
  /** Comma-separated Wayline user ids that may open the owner page. Empty: nobody. */
  OWNER_USER_IDS?: string;
  POLAR_ACCESS_TOKEN?: string;
  POLAR_ACTIVE_PRODUCT_ID?: string;
  /** Local smoke tests only: loopback URL of a mock Polar API. Ignored unless it is loopback. */
  POLAR_API_URL?: string;
  POLAR_FOUNDING_PRODUCT_ID?: string;
  POLAR_SERVER?: string;
  POLAR_STANDARD_PRODUCT_ID?: string;
  POLAR_WEBHOOK_SECRET?: string;
  ROOM_TICKET_SECRET?: string;
  STADIA_API_KEY?: string;
  /** Comma-separated Wayline user ids allowed to connect Strava; empty = everyone (worker/strava/config.ts). */
  STRAVA_ALLOWED_USER_IDS?: string;
  STRAVA_CLIENT_ID?: string;
  STRAVA_CLIENT_SECRET?: string;
  /** "1" or "true" turns on the Strava runs layer (worker/strava). Default off. */
  STRAVA_ENABLED?: string;
  /** First-come cap on connected accounts outside STRAVA_ALLOWED_USER_IDS (worker/strava/config.ts). */
  STRAVA_MAX_ATHLETES?: string;
  STRAVA_REDIRECT_URI?: string;
  STRAVA_TOKEN_SECRET?: string;
  STRAVA_WEBHOOK_VERIFY_TOKEN?: string;
  SUPABASE_PUBLISHABLE_KEY?: string;
  SUPABASE_SERVICE_ROLE_KEY?: string;
  SUPABASE_URL?: string;
}

type Expect<T extends true> = T;
/**
 * Compile-time guard: every binding/secret in wrangler.jsonc and .dev.vars.example (as generated
 * into worker/worker-configuration.d.ts by `npm run cf-typegen`) must be declared on Env above.
 */
export type EnvCoversWranglerConfig = Expect<
  [Exclude<keyof GeneratedEnv, keyof Env>] extends [never] ? true : false
>;
