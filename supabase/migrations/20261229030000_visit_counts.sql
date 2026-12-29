-- Daily totals of visits and what came of them, per campaign code (worker/visits).
--
-- Only totals: no row stands for a person, a visit, a route or an account, and nothing here can be
-- joined to one. The Worker is the only reader and writer (service role).

create table if not exists public.visit_counts (
  -- UTC day.
  day date not null default (now() at time zone 'utc')::date,
  -- 'direct', 'other' or a campaign code such as '1a' (shared/visits.ts).
  source text not null check (source ~ '^[a-z0-9]{1,12}$'),
  step text not null check (step in ('visit', 'route', 'second_person', 'account')),
  total bigint not null default 0 check (total >= 0),
  primary key (day, source, step)
);

alter table public.visit_counts enable row level security;
-- No policies: service_role only (the advisor's "RLS enabled, no policy" note is intended).
revoke all on table public.visit_counts from anon, authenticated;
grant all on table public.visit_counts to service_role;

-- Adds one to today's total. One statement, so simultaneous visits never overwrite each other.
create or replace function public.count_visit_step(p_source text, p_step text)
returns void
language sql
security invoker
set search_path = ''
as $$
  insert into public.visit_counts as c (source, step, total)
  values (p_source, p_step, 1)
  on conflict (day, source, step) do update set total = c.total + 1;
$$;

revoke all on function public.count_visit_step(text, text) from public, anon, authenticated;
grant execute on function public.count_visit_step(text, text) to service_role;
