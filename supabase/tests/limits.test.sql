-- Behaviour tests for the saved_routes and heatmap_tracks plan limits, run as the `authenticated`
-- role with a JWT subject (as PostgREST does), so RLS and the triggers are exercised together.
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

-- The SPA's write: supabase-js upsert with onConflict 'user_id,room_id'.
create function pg_temp.upsert_route(
  p_room text, p_title text default 'Route', p_folder text default null, p_tags text[] default '{}'
) returns void language sql as $$
  insert into public.saved_routes (user_id, room_id, title, folder, tags)
  values ((select auth.uid()), p_room, p_title, p_folder, p_tags)
  on conflict (user_id, room_id) do update
    set title = excluded.title, folder = excluded.folder, tags = excluded.tags, updated_at = now()
$$;

grant execute on all functions in schema pg_temp to authenticated;
do $$ begin execute format('grant usage on schema %I to authenticated', (select nspname from pg_namespace where oid = pg_my_temp_schema())); end $$;

insert into auth.users (id, email) values
  ('00000000-0000-4000-8000-0000000000f1', 'free@example.com'),
  ('00000000-0000-4000-8000-0000000000a1', 'pro@example.com'),
  ('00000000-0000-4000-8000-0000000000b1', 'lapsed@example.com');

select public.apply_subscription_event('lim_1', 'subscription.active',
  '00000000-0000-4000-8000-0000000000a1', 'polar', 'sub_pro', 'cus_pro', 'prod', 'founding_999',
  'active', now() + interval '300 days', null, false, now() - interval '1 hour');
select public.apply_subscription_event('lim_2', 'subscription.active',
  '00000000-0000-4000-8000-0000000000b1', 'polar', 'sub_lapsed', 'cus_lapsed', 'prod', 'founding_999',
  'active', now() + interval '300 days', null, false, now() - interval '1 hour');

set local role authenticated;

-- Free: 10 routes, the 11th is rejected -------------------------------------------------------------
select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-0000000000f1', true);
select pg_temp.upsert_route('free-' || g) from generate_series(1, 10) g;
select pg_temp.expect((select count(*) = 10 from public.saved_routes), 'free user has 10 routes');
select pg_temp.expect(
  pg_temp.fails($q$select pg_temp.upsert_route('free-11')$q$) = 'saved_route_limit_reached',
  '11th free insert rejected');
select pg_temp.expect(
  pg_temp.fails($q$insert into public.saved_routes (user_id, room_id) values ((select auth.uid()), 'free-plain-11')$q$)
    = 'saved_route_limit_reached',
  '11th plain insert rejected');
-- A multi-row upsert containing one new row fails as a whole (the client must cap what it pushes).
select pg_temp.expect(
  pg_temp.fails($q$insert into public.saved_routes (user_id, room_id, title)
    values ((select auth.uid()), 'free-1', 'x'), ((select auth.uid()), 'free-12', 'y')
    on conflict (user_id, room_id) do update set title = excluded.title$q$)
    = 'saved_route_limit_reached',
  'bulk upsert with a new row over the cap is rejected');
select pg_temp.expect((select title = 'Route' from public.saved_routes where room_id = 'free-1'),
  'and is atomic');

-- Upsert / update / delete of existing rows at the cap all work.
select pg_temp.upsert_route('free-3', 'Renamed at the cap');
select pg_temp.expect(
  (select title = 'Renamed at the cap' from public.saved_routes where room_id = 'free-3'),
  'upsert of an existing row allowed at the cap');
update public.saved_routes set pinned = true where room_id = 'free-4';
select pg_temp.expect((select pinned from public.saved_routes where room_id = 'free-4'), 'update at the cap');
delete from public.saved_routes where room_id = 'free-5';
select pg_temp.upsert_route('free-11');
select pg_temp.expect((select count(*) = 10 from public.saved_routes), 'a freed slot can be reused');

-- Free accounts cannot set folder/tags: cleared on insert, ignored on update.
delete from public.saved_routes where room_id = 'free-6';
select pg_temp.upsert_route('free-org', 'Organised', 'Gravel', array['long', 'hilly']);
select pg_temp.expect(
  (select folder is null and tags = '{}' from public.saved_routes where room_id = 'free-org'),
  'free insert stores no folder/tags');
select pg_temp.upsert_route('free-org', 'Organised 2', 'Gravel', array['long']);
update public.saved_routes set folder = 'Sneaky', tags = array['x'] where room_id = 'free-org';
select pg_temp.expect(
  (select folder is null and tags = '{}' and title = 'Organised 2'
     from public.saved_routes where room_id = 'free-org'),
  'free update cannot set folder/tags, other columns still save');

-- RLS still applies: no writing or reading other users' rows.
select pg_temp.expect(
  pg_temp.fails($q$insert into public.saved_routes (user_id, room_id)
    values ('00000000-0000-4000-8000-0000000000a1', 'intruder')$q$) like '%row-level security%',
  'cannot insert for another user');

-- Pro: unlimited, folders and tags ------------------------------------------------------------------
select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-0000000000a1', true);
select pg_temp.expect((select count(*) = 0 from public.saved_routes), 'pro user sees only own rows');
select pg_temp.upsert_route('pro-' || g, 'Route', 'Perth Long Runs', array['long']) from generate_series(1, 25) g;
select pg_temp.expect((select count(*) = 25 from public.saved_routes), 'pro is not capped');
select pg_temp.upsert_route('pro-1', 'Route', '  Gravel  ', array['a', 'b']);
select pg_temp.expect(
  (select folder = 'Gravel' and tags = array['a', 'b'] from public.saved_routes where room_id = 'pro-1'),
  'pro can change folder/tags (folder trimmed)');
select pg_temp.upsert_route('pro-1', 'Route', '   ', '{}');
select pg_temp.expect((select folder is null from public.saved_routes where room_id = 'pro-1'),
  'blank folder becomes null');
select pg_temp.expect(
  pg_temp.fails(format($q$select pg_temp.upsert_route('pro-2', 'Route', %L)$q$, repeat('x', 81)))
    = 'saved_route_folder_too_long', 'folder length bounded');
select pg_temp.expect(
  pg_temp.fails($q$select pg_temp.upsert_route('pro-2', 'Route', null,
    (select array_agg('t' || g) from generate_series(1, 21) g))$q$)
    = 'saved_route_too_many_tags', 'tag count bounded');
select pg_temp.expect(
  pg_temp.fails($q$select pg_temp.upsert_route('pro-2', 'Route', null, array['ok', ''])$q$)
    = 'saved_route_invalid_tag', 'empty tag refused');

-- Lapsed Pro with more than 10 rows: nothing is lost or locked --------------------------------------
select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-0000000000b1', true);
select pg_temp.upsert_route('old-' || g, 'Route ' || g, 'Club', array['crew']) from generate_series(1, 14) g;
reset role;
select public.apply_subscription_event('lim_3', 'subscription.revoked',
  '00000000-0000-4000-8000-0000000000b1', 'polar', 'sub_lapsed', 'cus_lapsed', 'prod', 'founding_999',
  'expired', null, now(), false, now());
select pg_temp.expect(not public.is_pro('00000000-0000-4000-8000-0000000000b1'), 'subscription lapsed');
set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-0000000000b1', true);

select pg_temp.expect((select count(*) = 14 from public.saved_routes), 'all 14 rows still readable');
-- The client keeps upserting whole rows, with whatever folder/tags it has (or none).
select pg_temp.upsert_route('old-1', 'Edited after lapse', 'Club', array['crew']);
select pg_temp.upsert_route('old-2', 'Edited, client dropped organisation', null, '{}');
select pg_temp.upsert_route('old-3', 'Edited, client tried a new folder', 'Other', array['new']);
update public.saved_routes set pinned = true, title = 'Pinned after lapse' where room_id = 'old-4';
select pg_temp.expect(
  (select bool_and(folder = 'Club' and tags = array['crew']) and count(*) = 14 from public.saved_routes),
  'folders and tags are preserved, not cleared, for every row');
select pg_temp.expect(
  (select array_agg(title order by room_id) = array['Edited after lapse',
     'Edited, client dropped organisation', 'Edited, client tried a new folder', 'Pinned after lapse']
     from public.saved_routes where room_id in ('old-1', 'old-2', 'old-3', 'old-4')),
  'rows above the cap stay editable');
select pg_temp.expect(
  pg_temp.fails($q$select pg_temp.upsert_route('new-after-lapse')$q$) = 'saved_route_limit_reached',
  'no new routes while above the free cap');
delete from public.saved_routes where room_id in ('old-10', 'old-11', 'old-12', 'old-13', 'old-14');
select pg_temp.expect((select count(*) = 9 from public.saved_routes), 'rows above the cap can be deleted');
select pg_temp.upsert_route('new-after-cleanup');
select pg_temp.expect(
  pg_temp.fails($q$select pg_temp.upsert_route('new-after-cleanup-2')$q$) = 'saved_route_limit_reached',
  'back under the cap: one more, then capped again');

-- Heatmap tracks: Pro only, bounded -----------------------------------------------------------------
select pg_temp.expect(
  pg_temp.fails($q$insert into public.heatmap_tracks (user_id, source, encoded_polyline, bbox)
    values ((select auth.uid()), 'gpx_upload', 'abc', array[115.8, -32.0, 115.9, -31.9])$q$)
    = 'pro_required', 'lapsed/free accounts cannot insert heatmap tracks');

select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-0000000000a1', true);
insert into public.heatmap_tracks (user_id, source, external_activity_id, encoded_polyline, bbox)
  values ((select auth.uid()), 'zip_import', 'act-1', 'abc', array[115.8, -32.0, 115.9, -31.9]);
select pg_temp.expect((select count(*) = 1 from public.heatmap_tracks), 'pro insert ok');
select pg_temp.expect(
  pg_temp.fails(format($q$insert into public.heatmap_tracks (user_id, source, encoded_polyline, bbox)
    values ((select auth.uid()), 'gpx_upload', %L, array[115.8, -32.0, 115.9, -31.9])$q$, repeat('x', 65537)))
    like '%heatmap_tracks_encoded_polyline_check%', 'polyline length capped');
select pg_temp.expect(
  pg_temp.fails($q$insert into public.heatmap_tracks (user_id, source, encoded_polyline, bbox)
    values ((select auth.uid()), 'gpx_upload', 'abc', array[115.8, -32.0])$q$)
    like '%heatmap_tracks_bbox_check%', 'bbox must have four numbers');
select pg_temp.expect(
  pg_temp.fails($q$insert into public.heatmap_tracks (user_id, source, encoded_polyline, bbox)
    values ('00000000-0000-4000-8000-0000000000b1', 'gpx_upload', 'abc', array[1, 2, 3, 4])$q$)
    ~ '(pro_required|row-level security)', 'insert for another user fails (plan check or RLS)');

-- Fill to the row cap without paying for 5,000 trigger runs.
reset role;
alter table public.heatmap_tracks disable trigger heatmap_tracks_enforce_plan;
insert into public.heatmap_tracks (user_id, source, external_activity_id, encoded_polyline, bbox)
  select '00000000-0000-4000-8000-0000000000a1', 'zip_import', 'bulk-' || g, 'abc', array[1, 2, 3, 4]
  from generate_series(1, 4998) g;
alter table public.heatmap_tracks enable trigger heatmap_tracks_enforce_plan;
set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-0000000000a1', true);

insert into public.heatmap_tracks (user_id, source, external_activity_id, encoded_polyline, bbox)
  values ((select auth.uid()), 'zip_import', 'act-5000', 'abc', array[1, 2, 3, 4]);
select pg_temp.expect((select count(*) = 5000 from public.heatmap_tracks), 'cap reached');
select pg_temp.expect(
  pg_temp.fails($q$insert into public.heatmap_tracks (user_id, source, external_activity_id, encoded_polyline, bbox)
    values ((select auth.uid()), 'zip_import', 'act-5001', 'abc', array[1, 2, 3, 4])$q$)
    = 'heatmap_track_limit_reached', 'row 5,001 rejected');
insert into public.heatmap_tracks (user_id, source, external_activity_id, encoded_polyline, bbox)
  values ((select auth.uid()), 'zip_import', 'act-1', 're-imported', array[1, 2, 3, 4])
  on conflict (user_id, source, external_activity_id) do update set encoded_polyline = excluded.encoded_polyline;
select pg_temp.expect(
  (select encoded_polyline = 're-imported' from public.heatmap_tracks where external_activity_id = 'act-1'),
  're-import of an existing activity allowed at the cap');
delete from public.heatmap_tracks where external_activity_id like 'bulk-%';
select pg_temp.expect((select count(*) = 2 from public.heatmap_tracks), 'tracks deletable');

-- Heatmap settings and room shares are owner-managed.
insert into public.heatmap_settings (user_id, privacy_zones)
  values ((select auth.uid()), '[{"lat": -31.95, "lng": 115.86, "radiusM": 300}]');
select pg_temp.expect(
  pg_temp.fails($q$update public.heatmap_settings set privacy_zones = '{"not": "an array"}'$q$)
    like '%heatmap_settings_privacy_zones_check%', 'privacy_zones must be an array');
insert into public.room_heatmap_shares (room_id, user_id) values ('room-abc', (select auth.uid()));
select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-0000000000f1', true);
select pg_temp.expect(
  (select count(*) = 0 from public.heatmap_settings) and (select count(*) = 0 from public.room_heatmap_shares)
    and (select count(*) = 0 from public.heatmap_tracks),
  'other users see none of it');

reset role;
rollback;
