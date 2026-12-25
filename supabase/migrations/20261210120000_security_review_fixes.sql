-- Security review fixes (2026-12-10).
--
-- ORDER: deploy the Worker that writes previews with the service-role key FIRST, then apply this
-- migration. Applied the other way round, preview writes from the old Worker fail until deploy.

-- 1. Route previews: only the Worker writes them (after checking the caller can edit the room).
--    Until now anon/authenticated could insert or overwrite any room's preview straight through
--    PostgREST by sending a matching x-wayline-room-id header, which skipped the Worker check.
--    The single-room read policy stays: the SPA and link unfurls still read by header.
drop policy if exists "Single room preview insert by exact header" on public.route_previews;
drop policy if exists "Single room preview update by exact header" on public.route_previews;
revoke insert, update, delete on table public.route_previews from anon, authenticated;

-- 2. Heatmap tracks: the Pro check ran on INSERT only, so a free or lapsed account could still
--    rewrite its existing rows (any polyline up to 64 KB, any bbox). Updates now need Pro too and
--    cannot move a row to another user. Reading and deleting own rows stay open after Pro lapses.
create or replace function public.heatmap_tracks_enforce_plan()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row_limit constant integer := 5000;
begin
  if tg_op = 'UPDATE' and new.user_id is distinct from old.user_id then
    raise exception 'heatmap_track_owner_immutable' using errcode = 'P0001';
  end if;

  if not public.is_pro(new.user_id) then
    raise exception 'pro_required'
      using errcode = 'P0001', detail = 'Heatmaps are a Wayline Pro feature.';
  end if;

  if tg_op = 'UPDATE' then
    return new;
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
  before insert or update on public.heatmap_tracks
  for each row execute function public.heatmap_tracks_enforce_plan();
