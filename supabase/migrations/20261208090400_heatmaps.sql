-- Personal and crew heatmaps (Part B 3.2, A5.2, A5.6): simplified, privacy-trimmed polylines only.

-- 1. Tracks --------------------------------------------------------------------------------------

create table if not exists public.heatmap_tracks (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  source text not null check (source in ('garmin_webhook', 'gpx_upload', 'fit_upload', 'zip_import')),
  external_activity_id text check (char_length(external_activity_id) <= 128),
  sport text not null default 'run' check (sport in ('run', 'bike', 'other')),
  started_at timestamptz,
  -- Polyline5/6 simplified to about 15 m: 1 to 2 KB per 10 km. The cap stops a single row from
  -- carrying a raw, unsimplified track.
  encoded_polyline text not null check (char_length(encoded_polyline) between 1 and 65536),
  -- [minLng, minLat, maxLng, maxLat]
  bbox double precision[] not null check (array_ndims(bbox) = 1 and cardinality(bbox) = 4),
  distance_meters integer not null default 0 check (distance_meters >= 0),
  created_at timestamptz not null default now(),
  -- Leading user_id also serves the foreign key and "all of my tracks" reads (A7.4).
  unique (user_id, source, external_activity_id)
);

alter table public.heatmap_tracks enable row level security;

drop policy if exists "Users manage own heatmap tracks" on public.heatmap_tracks;
create policy "Users manage own heatmap tracks"
  on public.heatmap_tracks for all
  to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);

revoke all on table public.heatmap_tracks from anon;

-- Pro-only inserts with a per-user row cap, so free accounts cannot fill the database. Existing
-- rows stay readable and deletable after Pro lapses.
create or replace function public.heatmap_tracks_enforce_plan()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row_limit constant integer := 5000;
begin
  if not public.is_pro(new.user_id) then
    raise exception 'pro_required'
      using errcode = 'P0001', detail = 'Heatmaps are a Wayline Pro feature.';
  end if;

  perform pg_advisory_xact_lock(hashtextextended('wayline.heatmap_tracks:' || new.user_id::text, 0));
  -- Re-importing an activity is an upsert of an existing row (BEFORE INSERT fires first), not growth.
  if new.external_activity_id is not null and exists (
    select 1 from public.heatmap_tracks t
    where t.user_id = new.user_id
      and t.source = new.source
      and t.external_activity_id = new.external_activity_id
  ) then
    return new;
  end if;
  if (select count(*) from public.heatmap_tracks t where t.user_id = new.user_id) >= v_row_limit then
    raise exception 'heatmap_track_limit_reached'
      using errcode = 'P0001', detail = format('Heatmaps hold up to %s tracks.', v_row_limit);
  end if;
  return new;
end;
$$;

revoke all on function public.heatmap_tracks_enforce_plan() from public, anon, authenticated;

drop trigger if exists heatmap_tracks_enforce_plan on public.heatmap_tracks;
create trigger heatmap_tracks_enforce_plan
  before insert on public.heatmap_tracks
  for each row execute function public.heatmap_tracks_enforce_plan();

-- 2. Opt-in crew heatmap sharing ("shared with this room", A7.2) ---------------------------------

create table if not exists public.room_heatmap_shares (
  room_id text not null check (room_id ~ '^[a-zA-Z0-9_-]{4,64}$'),
  user_id uuid not null references auth.users (id) on delete cascade,
  shared_at timestamptz not null default now(),
  primary key (room_id, user_id)
);

create index if not exists room_heatmap_shares_user_id_idx on public.room_heatmap_shares (user_id);

alter table public.room_heatmap_shares enable row level security;

drop policy if exists "Users manage own room heatmap shares" on public.room_heatmap_shares;
create policy "Users manage own room heatmap shares"
  on public.room_heatmap_shares for all
  to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);

revoke all on table public.room_heatmap_shares from anon;

-- 3. Heatmap settings: privacy zones for server-side trimming of Garmin pushes (A5.2) -----------

create table if not exists public.heatmap_settings (
  user_id uuid primary key references auth.users (id) on delete cascade,
  -- [{ "lat": .., "lng": .., "radiusM": .. }, ...]
  privacy_zones jsonb not null default '[]'::jsonb
    check (jsonb_typeof(privacy_zones) = 'array' and pg_column_size(privacy_zones) <= 8192),
  updated_at timestamptz not null default now()
);

alter table public.heatmap_settings enable row level security;

drop policy if exists "Users manage own heatmap settings" on public.heatmap_settings;
create policy "Users manage own heatmap settings"
  on public.heatmap_settings for all
  to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);

revoke all on table public.heatmap_settings from anon;
