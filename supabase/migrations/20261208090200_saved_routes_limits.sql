-- Saved-route limits enforced in Postgres (A5.6, decision D3). The SPA writes public.saved_routes
-- directly with supabase-js, so nothing in the client can be trusted to hold these.
--
--   * Free accounts sync at most 10 routes; Pro is unlimited.
--   * Rows that already exist are never blocked: reads, updates and deletes keep working above
--     the cap (grandfathered accounts, lapsed Pro), and an upsert of an existing row is allowed.
--   * folder / tags are Pro features.

alter table public.saved_routes
  add column if not exists folder text,
  add column if not exists tags text[] not null default '{}';

create or replace function public.saved_routes_enforce_plan()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_free_limit constant integer := 10;
  v_is_pro boolean;
  v_tag text;
begin
  if tg_op = 'INSERT' then
    -- Serialise one user's inserts so two concurrent requests cannot both take the last slot.
    perform pg_advisory_xact_lock(hashtextextended('wayline.saved_routes:' || new.user_id::text, 0));
    v_is_pro := public.is_pro(new.user_id);

    if not v_is_pro then
      -- BEFORE INSERT also fires for `insert ... on conflict do update` (the SPA's upsert), before
      -- conflict resolution. A row that already exists is an update, never a new route.
      if not exists (
        select 1 from public.saved_routes r
        where r.user_id = new.user_id and r.room_id = new.room_id
      ) and (
        select count(*) from public.saved_routes r where r.user_id = new.user_id
      ) >= v_free_limit then
        raise exception 'saved_route_limit_reached'
          using errcode = 'P0001',
                detail = format('Free accounts can sync up to %s routes.', v_free_limit),
                hint = 'Upgrade to Wayline Pro for unlimited saved routes.';
      end if;
      -- New rows from a non-Pro account carry no organisation. For an upsert of an existing row
      -- these become the proposed values, and the UPDATE branch below then keeps what is stored.
      new.folder := null;
      new.tags := '{}';
    end if;

  elsif new.folder is distinct from old.folder or new.tags is distinct from old.tags then
    -- UPDATE that touches folder/tags. Non-Pro accounts cannot change them, but the stored values
    -- are kept rather than cleared or rejected: a lapsed Pro user's rows stay fully editable
    -- (title, pin, stats) whatever the client sends, and their folders and tags are still there
    -- if they come back. Never destructive (plan principle 5).
    if not public.is_pro(new.user_id) then
      new.folder := old.folder;
      new.tags := old.tags;
      return new;
    end if;
  else
    return new;
  end if;

  -- Normalise and bound what Pro accounts store.
  new.folder := nullif(btrim(new.folder), '');
  new.tags := coalesce(new.tags, '{}');
  if char_length(new.folder) > 80 then
    raise exception 'saved_route_folder_too_long'
      using errcode = '22001', detail = 'Folder names are limited to 80 characters.';
  end if;
  if cardinality(new.tags) > 20 then
    raise exception 'saved_route_too_many_tags'
      using errcode = '22023', detail = 'A route can have up to 20 tags.';
  end if;
  foreach v_tag in array new.tags loop
    if v_tag is null or btrim(v_tag) = '' or char_length(v_tag) > 40 then
      raise exception 'saved_route_invalid_tag'
        using errcode = '22023', detail = 'Tags must be 1 to 40 characters.';
    end if;
  end loop;

  return new;
end;
$$;

revoke all on function public.saved_routes_enforce_plan() from public, anon, authenticated;

drop trigger if exists saved_routes_enforce_plan on public.saved_routes;
create trigger saved_routes_enforce_plan
  before insert or update on public.saved_routes
  for each row execute function public.saved_routes_enforce_plan();

-- Folder chips and tag filters in the route library.
create index if not exists saved_routes_user_folder_idx
  on public.saved_routes (user_id, folder)
  where folder is not null;
