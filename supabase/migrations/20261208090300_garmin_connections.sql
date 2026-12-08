-- Cross-device Garmin connections for Pro accounts (Part B 3.2, A6.1). The Worker is the only
-- reader and writer (service role, after verifying the caller's Supabase JWT); tokens are sealed
-- with AES-256-GCM before they reach this table.

create table if not exists public.garmin_connections (
  user_id uuid primary key references auth.users (id) on delete cascade,
  garmin_user_id text unique,
  encrypted_tokens text not null,
  -- Compare-and-swap counter for refresh: Garmin rotates refresh tokens, so a refresh writes
  -- `... set token_version = token_version + 1 where user_id = $1 and token_version = $2` and a
  -- loser of the race re-reads instead of overwriting the winner's tokens.
  token_version integer not null default 0,
  permissions text[] not null default array['COURSE_IMPORT'],
  activity_sync_enabled boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.garmin_connections enable row level security;
-- No policies: service_role only. (The advisor's informational "RLS enabled, no policy" note on
-- this table is intended.)
revoke all on table public.garmin_connections from anon, authenticated;
grant all on table public.garmin_connections to service_role;
