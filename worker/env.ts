/** Bindings and secrets available to the Wayline Worker. Extend here; keep alphabetical within groups. */
export interface Env {
  ASSETS: Fetcher;
  ROUTE_ROOMS: DurableObjectNamespace;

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
