-- Route shape for the My routes thumbnails: a small polyline (at most ~48 points, Google
-- encoded-polyline format, 1e-4 degree precision) of the Main route. Nullable and additive, so
-- older clients keep working; rows without a shape show the sport icon instead.

alter table public.saved_routes
  add column if not exists shape text;

do $$
begin
  if not exists (
    select 1 from pg_catalog.pg_constraint
    where conname = 'saved_routes_shape_len' and conrelid = 'public.saved_routes'::regclass
  ) then
    alter table public.saved_routes
      add constraint saved_routes_shape_len check (shape is null or char_length(shape) <= 2000);
  end if;
end $$;
