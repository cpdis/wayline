-- Heatmap isolation and crew aggregation: RLS between users (tracks, settings, shares), the share
-- limits, and what public.room_heatmap_tracks() does and does not return.
begin;

create function pg_temp.expect(p_ok boolean, p_what text) returns void
language plpgsql as $$
begin
  if p_ok is not true then
    raise exception 'assertion failed: %', p_what;
  end if;
end $$;

create function pg_temp.fails(p_sql text) returns text
language plpgsql as $$
begin
  execute p_sql;
  raise exception 'expected failure, but succeeded: %', p_sql using errcode = 'XX000';
exception
  when sqlstate 'XX000' then raise;
  when others then return sqlerrm;
end $$;

-- Rows a statement touched, for "an UPDATE/DELETE under RLS silently matches nothing".
create function pg_temp.affected(p_sql text) returns bigint
language plpgsql as $$
declare n bigint;
begin
  execute p_sql;
  get diagnostics n = row_count;
  return n;
end $$;

grant execute on all functions in schema pg_temp to authenticated, anon, service_role;
do $$ begin execute format('grant usage on schema %I to authenticated, anon, service_role', (select nspname from pg_namespace where oid = pg_my_temp_schema())); end $$;

-- Ana, Ben and Cy are Pro; Dee's plan has lapsed; Eve never paid.
insert into auth.users (id, email) values
  ('00000000-0000-4000-8000-00000000a001', 'ana@example.com'),
  ('00000000-0000-4000-8000-00000000b001', 'ben@example.com'),
  ('00000000-0000-4000-8000-00000000c001', 'cy@example.com'),
  ('00000000-0000-4000-8000-00000000d001', 'dee@example.com'),
  ('00000000-0000-4000-8000-00000000e001', 'eve@example.com');

select public.apply_subscription_event('hm_' || u, 'subscription.active', u::uuid, 'polar',
  'sub_' || u, 'cus_' || u, 'prod', 'founding_999', 'active', now() + interval '300 days', null, false,
  now() - interval '1 hour')
from unnest(array[
  '00000000-0000-4000-8000-00000000a001', '00000000-0000-4000-8000-00000000b001',
  '00000000-0000-4000-8000-00000000c001', '00000000-0000-4000-8000-00000000d001']) u;

set local role authenticated;

-- Each Pro user writes their own data, as the SPA does ------------------------------------------------
select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-00000000a001', true);
insert into public.heatmap_tracks (user_id, source, external_activity_id, sport, started_at, encoded_polyline, bbox)
  select (select auth.uid()), 'zip_import', 'ana-' || g, case when g % 2 = 0 then 'run' else 'bike' end,
    timestamptz '2026-01-01' + g * interval '1 day', 'ANA' || g, array[115.8, -32.0, 115.9, -31.9]
  from generate_series(1, 6) g;
insert into public.heatmap_settings (user_id, privacy_zones, trim_ends_m)
  values ((select auth.uid()), '[{"lat": -31.95, "lng": 115.86, "radiusM": 300}]', 200);
insert into public.room_heatmap_shares (room_id, user_id) values ('room-crew', (select auth.uid()));

select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-00000000b001', true);
insert into public.heatmap_tracks (user_id, source, external_activity_id, sport, started_at, encoded_polyline, bbox)
  select (select auth.uid()), 'gpx_upload', 'ben-' || g, 'run', timestamptz '2026-02-01' + g * interval '1 day',
    'BEN' || g, array[115.8, -32.0, 115.9, -31.9]
  from generate_series(1, 3) g;
insert into public.heatmap_settings (user_id, privacy_zones) values ((select auth.uid()), '[{"lat": 51.5, "lng": -0.12, "radiusM": 500}]');
insert into public.room_heatmap_shares (room_id, user_id) values ('room-crew', (select auth.uid()));
insert into public.room_heatmap_shares (room_id, user_id) values ('room-other', (select auth.uid()));

-- Cy has tracks but shares nowhere.
select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-00000000c001', true);
insert into public.heatmap_tracks (user_id, source, external_activity_id, sport, encoded_polyline, bbox)
  select (select auth.uid()), 'fit_upload', 'cy-' || g, 'run', 'CY' || g, array[1, 2, 3, 4] from generate_series(1, 4) g;

-- Dee imported and shared while Pro.
select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-00000000d001', true);
insert into public.heatmap_tracks (user_id, source, external_activity_id, sport, encoded_polyline, bbox)
  select (select auth.uid()), 'fit_upload', 'dee-' || g, 'other', 'DEE' || g, array[1, 2, 3, 4] from generate_series(1, 2) g;
insert into public.room_heatmap_shares (room_id, user_id) values ('room-crew', (select auth.uid()));

-- RLS: nobody reads or changes anybody else's rows ----------------------------------------------------
select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-00000000b001', true);
select pg_temp.expect((select count(*) = 3 from public.heatmap_tracks), 'Ben sees only his 3 tracks');
select pg_temp.expect((select bool_and(user_id = auth.uid()) from public.heatmap_tracks), 'every visible track is his');
select pg_temp.expect((select count(*) = 1 and bool_and(user_id = auth.uid()) from public.heatmap_settings),
  'Ben sees only his own settings (not Ana''s home zone)');
select pg_temp.expect((select count(*) = 2 and bool_and(user_id = auth.uid()) from public.room_heatmap_shares),
  'Ben sees only his own shares, not who else shares in the room');
select pg_temp.expect(
  pg_temp.affected($q$update public.heatmap_tracks set encoded_polyline = 'x' where user_id = '00000000-0000-4000-8000-00000000a001'$q$) = 0,
  'cannot update another user''s tracks');
select pg_temp.expect(
  pg_temp.affected($q$delete from public.heatmap_tracks where user_id <> (select auth.uid())$q$) = 0,
  'cannot delete another user''s tracks');
select pg_temp.expect(
  pg_temp.affected($q$update public.heatmap_settings set privacy_zones = '[]' where user_id <> (select auth.uid())$q$) = 0,
  'cannot change another user''s zones');
select pg_temp.expect(
  pg_temp.affected($q$delete from public.room_heatmap_shares where user_id <> (select auth.uid())$q$) = 0,
  'cannot remove another user''s share');
select pg_temp.expect(
  pg_temp.fails($q$insert into public.room_heatmap_shares (room_id, user_id) values ('room-crew', '00000000-0000-4000-8000-00000000c001')$q$)
    like '%row-level security%', 'cannot opt another user in');
select pg_temp.expect(
  pg_temp.fails($q$insert into public.heatmap_settings (user_id) values ('00000000-0000-4000-8000-00000000c001')$q$)
    like '%row-level security%', 'cannot write another user''s settings');
select pg_temp.expect(
  pg_temp.fails($q$update public.heatmap_tracks set user_id = '00000000-0000-4000-8000-00000000a001'$q$)
    like '%row-level security%', 'cannot give tracks to another user');
select pg_temp.expect(
  pg_temp.fails($q$select public.room_heatmap_tracks('room-crew')$q$) like '%permission denied%',
  'clients cannot call the crew aggregation directly');
select pg_temp.expect(
  pg_temp.fails($q$select public.is_pro('00000000-0000-4000-8000-00000000a001')$q$) like '%permission denied%',
  'clients cannot probe other accounts'' plans');

reset role;
set local role anon;
select pg_temp.expect(
  pg_temp.fails($q$select count(*) from public.heatmap_tracks$q$) like '%permission denied%'
    and pg_temp.fails($q$select count(*) from public.heatmap_settings$q$) like '%permission denied%'
    and pg_temp.fails($q$select count(*) from public.room_heatmap_shares$q$) like '%permission denied%'
    and pg_temp.fails($q$select public.room_heatmap_tracks('room-crew')$q$) like '%permission denied%',
  'signed-out visitors reach none of it');
reset role;
set local role authenticated;

-- Change marker and settings checks --------------------------------------------------------------------
select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-00000000a001', true);
update public.heatmap_tracks set updated_at = now() - interval '1 day';
select pg_temp.expect((select bool_and(updated_at = now()) from public.heatmap_tracks),
  'updated_at is set by the server on every update, whatever the client sends');
select pg_temp.expect(
  pg_temp.fails($q$update public.heatmap_settings set trim_ends_m = 5000$q$) like '%heatmap_settings_trim_ends_m_check%',
  'end trim is bounded');

-- Shares: Pro-only and capped; existing ones survive a lapse and can be removed ------------------------
select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-00000000e001', true);
select pg_temp.expect(
  pg_temp.fails($q$insert into public.room_heatmap_shares (room_id, user_id) values ('room-crew', (select auth.uid()))$q$)
    = 'pro_required', 'free accounts cannot share a heatmap');

select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-00000000c001', true);
insert into public.room_heatmap_shares (room_id, user_id)
  select 'cap-room-' || g, (select auth.uid()) from generate_series(1, 50) g;
select pg_temp.expect(
  pg_temp.fails($q$insert into public.room_heatmap_shares (room_id, user_id) values ('cap-room-51', (select auth.uid()))$q$)
    = 'heatmap_share_limit_reached', 'the 51st room share is rejected');
insert into public.room_heatmap_shares (room_id, user_id) values ('cap-room-7', (select auth.uid()))
  on conflict (room_id, user_id) do nothing;
select pg_temp.expect((select count(*) = 50 from public.room_heatmap_shares), 'toggling an existing share on again is allowed at the cap');
delete from public.room_heatmap_shares;

-- Dee's plan lapses.
reset role;
update public.subscriptions set status = 'expired', ends_at = now() - interval '1 day'
  where user_id = '00000000-0000-4000-8000-00000000d001';
set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-00000000d001', true);
select pg_temp.expect((select count(*) = 2 from public.heatmap_tracks) and (select count(*) = 1 from public.room_heatmap_shares),
  'a lapsed account still sees its tracks and its share');
select pg_temp.expect(
  pg_temp.fails($q$insert into public.room_heatmap_shares (room_id, user_id) values ('room-new', (select auth.uid()))$q$)
    = 'pro_required', 'a lapsed account cannot start sharing somewhere new');

-- Crew aggregation, as the Worker calls it -----------------------------------------------------------------
reset role;
set local role service_role;

create temporary table crew on commit drop as select public.room_heatmap_tracks('room-crew') as j;
select pg_temp.expect((select (j ->> 'sharers')::int = 2 from crew), 'two Pro sharers in the room (Dee has lapsed)');
select pg_temp.expect((select (j ->> 'contributors')::int = 2 from crew), 'both contribute tracks');
select pg_temp.expect((select jsonb_array_length(j -> 'tracks') = 9 from crew), 'Ana''s 6 + Ben''s 3 tracks, nobody else''s');
select pg_temp.expect((select (j ->> 'truncated')::boolean = false from crew), 'nothing was cut');
select pg_temp.expect(
  (select bool_and(t ->> 'p' ~ '^(ANA|BEN)[0-9]$') from crew, jsonb_array_elements(j -> 'tracks') t),
  'only opted-in members: none of Cy''s (not sharing) or Dee''s (lapsed) tracks');
select pg_temp.expect(
  (select bool_and((select array_agg(k order by k) from jsonb_object_keys(t) k) = array['p', 's'])
   from crew, jsonb_array_elements(j -> 'tracks') t),
  'a track is exactly {s, p}: no user id, no row id, no date');
select pg_temp.expect(
  (select j::text !~ '00000000-0000-4000' and j::text !~ '2026-0' from crew),
  'no uuid and no date anywhere in the payload');
select pg_temp.expect(
  (select (array_agg(left(t ->> 'p', 3) order by ord))::text not in ('{ANA,ANA,ANA,ANA,ANA,ANA,BEN,BEN,BEN}', '{BEN,BEN,BEN,ANA,ANA,ANA,ANA,ANA,ANA}')
   from crew, jsonb_array_elements(j -> 'tracks') with ordinality as x(t, ord)),
  'tracks are not grouped by owner');

select pg_temp.expect(
  (select jsonb_array_length(public.room_heatmap_tracks('room-other') -> 'tracks') = 3
     and (public.room_heatmap_tracks('room-other') ->> 'contributors')::int = 1),
  'another room holds only what was shared there');
select pg_temp.expect(
  (select public.room_heatmap_tracks('room-nobody') = '{"sharers": 0, "contributors": 0, "truncated": false, "tracks": []}'::jsonb),
  'a room nobody shares in is empty');

-- Caps: per sharer, total rows, total size; everyone's newest first.
select pg_temp.expect(
  (select jsonb_array_length(j -> 'tracks') = 4 and (j ->> 'truncated')::boolean and (j ->> 'contributors')::int = 2
   from (select public.room_heatmap_tracks('room-crew', 100, 2) as j) q),
  'per-sharer cap keeps two tracks each');
select pg_temp.expect(
  (select (select array_agg(t ->> 'p' order by t ->> 'p') from jsonb_array_elements(j -> 'tracks') t)
     = array['ANA5', 'ANA6', 'BEN2', 'BEN3']
   from (select public.room_heatmap_tracks('room-crew', 100, 2) as j) q),
  'the kept tracks are each sharer''s most recent');
select pg_temp.expect(
  (select jsonb_array_length(j -> 'tracks') = 4
     and (select count(*) filter (where t ->> 'p' like 'ANA%') = 2 from jsonb_array_elements(j -> 'tracks') t)
   from (select public.room_heatmap_tracks('room-crew', 4) as j) q),
  'the total cap is filled round-robin, so one sharer cannot crowd out another');
select pg_temp.expect(
  (select jsonb_array_length(j -> 'tracks') = 2 and (j ->> 'truncated')::boolean
   from (select public.room_heatmap_tracks('room-crew', 100, 100, 9) as j) q),
  'the size cap stops at 9 characters of polyline');
select pg_temp.expect(
  (select jsonb_array_length(public.room_heatmap_tracks('room-crew', -1, -1, -1) -> 'tracks') = 0),
  'nonsense caps return nothing');

-- Ben stops sharing: his tracks leave the room at once.
reset role;
delete from public.room_heatmap_shares where room_id = 'room-crew' and user_id = '00000000-0000-4000-8000-00000000b001';
set local role service_role;
select pg_temp.expect(
  (select jsonb_array_length(j -> 'tracks') = 6 and (j ->> 'contributors')::int = 1
     and (select bool_and(t ->> 'p' like 'ANA%') from jsonb_array_elements(j -> 'tracks') t)
   from (select public.room_heatmap_tracks('room-crew') as j) q),
  'after opting out only Ana''s tracks remain');

-- Deleting an account removes everything of theirs.
reset role;
delete from auth.users where id = '00000000-0000-4000-8000-00000000a001';
select pg_temp.expect(
  (select count(*) = 0 from public.heatmap_tracks where user_id = '00000000-0000-4000-8000-00000000a001')
    and (select count(*) = 0 from public.heatmap_settings where user_id = '00000000-0000-4000-8000-00000000a001')
    and (select count(*) = 0 from public.room_heatmap_shares where user_id = '00000000-0000-4000-8000-00000000a001'),
  'account deletion cascades to tracks, zones and shares');

rollback;
