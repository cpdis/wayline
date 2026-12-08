-- Baseline for local development only (`supabase db reset`, supabase/tests/run.sh).
--
-- public.saved_routes already exists in production and predates this repo's schema history, so
-- every statement here is a no-op there: the table is created only when missing, and the owner
-- policy only when the table has no policies at all. It mirrors the production shape the SPA
-- relies on (src/lib/savedRoutes.ts) so that the following migrations apply to an empty database.
-- public.route_previews is not touched by Phase 2 and is not recreated here.

create table if not exists public.saved_routes (
  user_id uuid not null references auth.users (id) on delete cascade,
  room_id text not null,
  title text not null default 'Untitled Course',
  sport text not null default 'run',
  distance_m double precision not null default 0,
  ascent_m double precision not null default 0,
  waypoint_count integer not null default 0,
  pinned boolean not null default false,
  updated_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  primary key (user_id, room_id)
);

alter table public.saved_routes enable row level security;

do $$
begin
  if not exists (
    select 1 from pg_catalog.pg_policies where schemaname = 'public' and tablename = 'saved_routes'
  ) then
    create policy "Users manage own saved routes"
      on public.saved_routes for all
      to authenticated
      using ((select auth.uid()) = user_id)
      with check ((select auth.uid()) = user_id);
  end if;
end
$$;
