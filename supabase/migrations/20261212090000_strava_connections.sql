-- Strava connections for the "My Strava runs" map layer (worker/strava).
--
-- Only OAuth tokens live here. Strava's API Policy (effective 2026-06-01) caps any cache of
-- Strava data at 7 days and bars storing location data (6.2, 5.7), so activities and polylines
-- are never written to the database: the browser fetches them through the Worker and keeps them
-- in IndexedDB for at most 7 days. The Worker is the only reader and writer (service role, after
-- verifying the caller's Supabase JWT); tokens are sealed with AES-256-GCM before they get here.

create table if not exists public.strava_connections (
  user_id uuid primary key references auth.users (id) on delete cascade,
  -- One Strava athlete maps to at most one Wayline account; webhook events are keyed by it.
  strava_athlete_id bigint not null unique check (strava_athlete_id > 0),
  encrypted_tokens text not null,
  -- Compare-and-swap counter for refresh: Strava invalidates the old refresh token as soon as it
  -- issues a new one, so a refresh writes `... where user_id = $1 and token_version = $2` and a
  -- loser of the race re-reads instead of overwriting the winner's tokens.
  token_version integer not null default 0,
  scopes text not null default '' check (char_length(scopes) <= 200),
  -- Set when a webhook says an activity was created, changed or deleted. The browser drops its
  -- cached copy when this is newer than the copy, so a deletion shows well inside 48 hours (6.3).
  data_changed_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.strava_connections enable row level security;
-- No policies: service_role only (the advisor's "RLS enabled, no policy" note is intended).
revoke all on table public.strava_connections from anon, authenticated;
grant all on table public.strava_connections to service_role;
