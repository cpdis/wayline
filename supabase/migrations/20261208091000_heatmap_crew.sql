-- Heatmaps, second part (Wave 3 item 9; A5.6, A7.2, A7.4): a change marker for the client cache,
-- the end-trim setting, limits on room shares, and the crew aggregation the Worker serves.

-- 1. Change marker ---------------------------------------------------------------------------------

-- The SPA fetches a user's whole set once and caches it (A7.4). `count` plus `max(updated_at)`
-- tells it whether the cache is still current: inserts and re-imports move updated_at, deletes
-- move the count.
alter table public.heatmap_tracks
  add column if not exists updated_at timestamptz not null default now();

create or replace function public.heatmap_tracks_touch()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

revoke all on function public.heatmap_tracks_touch() from public, anon, authenticated;

drop trigger if exists heatmap_tracks_touch on public.heatmap_tracks;
create trigger heatmap_tracks_touch
  before update on public.heatmap_tracks
  for each row execute function public.heatmap_tracks_touch();

comment on column public.heatmap_tracks.encoded_polyline is
  'Polyline5, simplified to about 15 m, privacy zones already cut out. A track cut in two by a zone is stored as its parts joined by ";" (never a valid polyline character), so the parts are never drawn bridged.';
comment on column public.heatmap_tracks.started_at is
  'Midnight UTC of the activity''s calendar day. The time of day is deliberately not stored.';

-- 2. End trim --------------------------------------------------------------------------------------

-- Optional "also drop the first and last N metres of every activity", applied with the zones:
-- in the browser for imports, in the Worker for Garmin pushes.
alter table public.heatmap_settings
  add column if not exists trim_ends_m integer not null default 0;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'heatmap_settings_trim_ends_m_check'
      and conrelid = 'public.heatmap_settings'::regclass
  ) then
    alter table public.heatmap_settings
      add constraint heatmap_settings_trim_ends_m_check check (trim_ends_m between 0 and 2000);
  end if;
end $$;

-- 3. Room shares: Pro-only, capped ---------------------------------------------------------------

-- Same pattern as heatmap_tracks: without it any account could insert unlimited share rows.
-- Existing shares stay readable and deletable after Pro lapses (and stop contributing, see 4).
create or replace function public.room_heatmap_shares_enforce_plan()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_share_limit constant integer := 50;
begin
  if not public.is_pro(new.user_id) then
    raise exception 'pro_required'
      using errcode = 'P0001', detail = 'Heatmaps are a Wayline Pro feature.';
  end if;

  perform pg_advisory_xact_lock(hashtextextended('wayline.room_heatmap_shares:' || new.user_id::text, 0));
  if exists (
    select 1 from public.room_heatmap_shares s
    where s.user_id = new.user_id and s.room_id = new.room_id
  ) then
    return new;
  end if;
  if (select count(*) from public.room_heatmap_shares s where s.user_id = new.user_id) >= v_share_limit then
    raise exception 'heatmap_share_limit_reached'
      using errcode = 'P0001', detail = format('A heatmap can be shared in up to %s rooms.', v_share_limit);
  end if;
  return new;
end;
$$;

revoke all on function public.room_heatmap_shares_enforce_plan() from public, anon, authenticated;

drop trigger if exists room_heatmap_shares_enforce_plan on public.room_heatmap_shares;
create trigger room_heatmap_shares_enforce_plan
  before insert on public.room_heatmap_shares
  for each row execute function public.room_heatmap_shares_enforce_plan();

-- 4. Crew aggregation ------------------------------------------------------------------------------

-- The merged tracks of everyone who shares their heatmap in a room, for the Worker
-- (GET /api/rooms-heatmap/:roomId, service role). The Worker checks that the caller is a sharer
-- of that room before it serves this.
--
-- What comes out: sport and geometry only. No user ids, no row ids, no dates, and the tracks are
-- in an order unrelated to who they belong to. That is not anonymity (A7.2): with one or two
-- contributors everyone in the room knows whose lines they are, which is why `contributors` is
-- returned for the UI to say so.
--
-- Only sharers who are Pro right now contribute: a lapsed account cannot see the crew layer, so
-- it must not keep feeding it either.
--
-- Caps: each sharer's p_max_per_user most recent activities, then p_max_tracks rows and
-- p_max_chars of polyline in total, filled round-robin (everyone's newest first) so one person
-- with 5,000 activities cannot crowd the others out.
create or replace function public.room_heatmap_tracks(
  p_room_id text,
  p_max_tracks integer default 3000,
  p_max_per_user integer default 1500,
  p_max_chars integer default 3000000
)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  with sharers as (
    select s.user_id
    from public.room_heatmap_shares s
    where s.room_id = p_room_id
      and public.is_pro(s.user_id)
  ),
  ranked as (
    select
      t.user_id,
      t.sport,
      t.encoded_polyline,
      md5(t.id::text || p_room_id) as shuffle,
      row_number() over (partition by t.user_id order by t.started_at desc nulls last, t.id) as rn
    from public.heatmap_tracks t
    join sharers using (user_id)
  ),
  budgeted as (
    select
      r.user_id,
      r.sport,
      r.encoded_polyline,
      r.shuffle,
      row_number() over (order by r.rn, r.shuffle) as pick,
      sum(char_length(r.encoded_polyline)) over (order by r.rn, r.shuffle) as running_chars
    from ranked r
    where r.rn <= greatest(p_max_per_user, 0)
  ),
  picked as (
    select b.user_id, b.sport, b.encoded_polyline, b.shuffle
    from budgeted b
    where b.pick <= greatest(p_max_tracks, 0)
      and b.running_chars <= greatest(p_max_chars, 0)
  )
  select jsonb_build_object(
    'sharers', (select count(*) from sharers),
    'contributors', (select count(distinct user_id) from picked),
    'truncated', (select count(*) from ranked) > (select count(*) from picked),
    'tracks', coalesce(
      (select jsonb_agg(jsonb_build_object('s', p.sport, 'p', p.encoded_polyline) order by p.shuffle)
       from picked p),
      '[]'::jsonb
    )
  );
$$;

revoke all on function public.room_heatmap_tracks(text, integer, integer, integer)
  from public, anon, authenticated;
grant execute on function public.room_heatmap_tracks(text, integer, integer, integer) to service_role;
