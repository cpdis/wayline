-- Behaviour tests for subscriptions, apply_subscription_event(), is_pro() and their privileges.
-- Plain SQL assertions (no pgTAP); everything runs in one transaction that is rolled back.
begin;

create function pg_temp.expect(p_ok boolean, p_what text) returns void
language plpgsql as $$
begin
  if p_ok is not true then
    raise exception 'assertion failed: %', p_what;
  end if;
end $$;

-- Expects the statement to fail; returns the error message.
create function pg_temp.fails(p_sql text) returns text
language plpgsql as $$
begin
  execute p_sql;
  raise exception 'expected failure, but succeeded: %', p_sql using errcode = 'XX000';
exception
  when sqlstate 'XX000' then raise;
  when others then return sqlerrm;
end $$;

-- apply_subscription_event with test defaults.
create function pg_temp.ev(
  p_event_id text,
  p_user uuid,
  p_sub text,
  p_status text,
  p_updated timestamptz,
  p_renews timestamptz default null,
  p_ends timestamptz default null,
  p_type text default 'subscription.updated',
  p_plan text default 'founding_999',
  p_revoke boolean default false
) returns text language sql as $$
  select public.apply_subscription_event(
    p_event_id, p_type, p_user, 'polar', p_sub, 'cus_' || p_sub, 'prod_founding', p_plan,
    p_status, p_renews, p_ends, p_status = 'cancelled', p_updated, p_revoke
  )
$$;

insert into auth.users (id, email) values
  ('00000000-0000-4000-8000-00000000000a', 'a@example.com'),
  ('00000000-0000-4000-8000-00000000000b', 'b@example.com'),
  ('00000000-0000-4000-8000-00000000000c', 'c@example.com');

-- Entitlement rule table (A5.4); mirrored in worker/billing/entitlementRule.test.ts ----------------
do $$
declare
  n timestamptz := '2027-01-10 00:00:00+00';
  r record;
begin
  for r in
    select * from (values
      -- tier, status, renews_at offset, ends_at offset, revoked, expected
      ('pro',  'active',    interval '300 days',  null::interval,      false, true),
      ('pro',  'active',    interval '-2 days',   null,                false, true),   -- inside grace
      ('pro',  'active',    interval '-3 days',   null,                false, false),  -- grace boundary
      ('pro',  'active',    interval '-4 days',   null,                false, false),
      ('pro',  'active',    null,                 interval '30 days',  false, false),  -- no renewal date
      ('pro',  'on_trial',  interval '5 days',    null,                false, true),
      ('pro',  'on_trial',  interval '-4 days',   null,                false, false),
      ('pro',  'past_due',  interval '-1 day',    null,                false, true),
      ('pro',  'past_due',  interval '-2 days -23 hours', null,         false, true),
      ('pro',  'past_due',  interval '-3 days -1 hour',   null,         false, false),
      ('pro',  'cancelled', null,                 interval '20 days',  false, true),
      ('pro',  'cancelled', interval '300 days',  interval '-1 second', false, false), -- ends_at decides
      ('pro',  'cancelled', interval '300 days',  null,                false, false),
      ('pro',  'paused',    interval '300 days',  interval '300 days', false, false),
      ('pro',  'unpaid',    interval '300 days',  interval '300 days', false, false),
      ('pro',  'expired',   interval '300 days',  interval '300 days', false, false),
      ('pro',  'inactive',  interval '300 days',  interval '300 days', false, false),
      ('pro',  'mystery',   interval '300 days',  interval '300 days', false, false),
      ('free', 'active',    interval '300 days',  null,                false, false),
      ('pro',  'active',    interval '300 days',  null,                true,  false),  -- refunded
      ('pro',  'cancelled', null,                 interval '20 days',  true,  false)
    ) as t(tier, status, renews_off, ends_off, revoked, expected)
  loop
    perform pg_temp.expect(
      public.subscription_entitled(
        r.tier, r.status, n + r.renews_off, n + r.ends_off,
        case when r.revoked then n - interval '1 hour' end, n
      ) = r.expected,
      format('rule %s/%s renews %s ends %s revoked %s => %s',
             r.tier, r.status, r.renews_off, r.ends_off, r.revoked, r.expected)
    );
  end loop;
end $$;

-- First event creates the row; duplicate webhook-id is a no-op ---------------------------------------
select pg_temp.expect(
  pg_temp.ev('evt_1', '00000000-0000-4000-8000-00000000000a', 'sub_A', 'active',
             now() - interval '10 minutes', now() + interval '365 days') = 'applied',
  'first event applied');
select pg_temp.expect(public.is_pro('00000000-0000-4000-8000-00000000000a'), 'A is pro');
select pg_temp.expect(not public.is_pro('00000000-0000-4000-8000-00000000000b'), 'B has no row, not pro');
select pg_temp.expect(not public.is_pro(null), 'null uid is not pro');

-- Same webhook-id again, carrying different (attacker- or replay-shaped) data: nothing changes.
select pg_temp.expect(
  pg_temp.ev('evt_1', '00000000-0000-4000-8000-00000000000a', 'sub_A', 'expired',
             now(), null, now()) = 'duplicate',
  'duplicate webhook-id');
select pg_temp.expect(
  (select status = 'active' and plan_code = 'founding_999' and tier = 'pro'
     from public.subscriptions where user_id = '00000000-0000-4000-8000-00000000000a'),
  'duplicate left the row untouched');
select pg_temp.expect((select count(*) = 1 from public.billing_events), 'one billing_events row');

-- Out-of-order events cannot resurrect an expired subscription --------------------------------------
select pg_temp.expect(
  pg_temp.ev('evt_2', '00000000-0000-4000-8000-00000000000a', 'sub_A', 'expired',
             now() - interval '1 minute', null, now() - interval '1 minute',
             'subscription.revoked') = 'applied',
  'expiry applied');
select pg_temp.expect(not public.is_pro('00000000-0000-4000-8000-00000000000a'), 'A expired');
select pg_temp.expect(
  pg_temp.ev('evt_3', '00000000-0000-4000-8000-00000000000a', 'sub_A', 'active',
             now() - interval '5 minutes', now() + interval '365 days') = 'stale',
  'late older update is stale');
select pg_temp.expect(
  pg_temp.ev('evt_3b', '00000000-0000-4000-8000-00000000000a', 'sub_A', 'active',
             (select provider_updated_at from public.subscriptions
               where user_id = '00000000-0000-4000-8000-00000000000a'),
             now() + interval '365 days') = 'stale',
  'equal timestamp is stale');
select pg_temp.expect(not public.is_pro('00000000-0000-4000-8000-00000000000a'), 'A still expired');
select pg_temp.expect(
  (select result = 'stale' from public.billing_events where event_id = 'evt_3'),
  'billing_events records the outcome');

-- A different subscription --------------------------------------------------------------------------
-- Stored sub_A is expired; an event for sub_OLD that grants nothing may not replace it...
select pg_temp.expect(
  pg_temp.ev('evt_4', '00000000-0000-4000-8000-00000000000a', 'sub_OLD', 'expired',
             now(), null, now() - interval '1 day') = 'other_subscription',
  'non-entitling other subscription ignored');
-- ...but a new, entitled subscription does (resubscribe after expiry).
select pg_temp.expect(
  pg_temp.ev('evt_5', '00000000-0000-4000-8000-00000000000a', 'sub_B', 'active',
             now() - interval '30 seconds', now() + interval '365 days',
             null, 'subscription.active', 'standard_1499') = 'applied',
  'new subscription replaces a lapsed one');
select pg_temp.expect(
  (select provider_subscription_id = 'sub_B' and plan_code = 'standard_1499'
     from public.subscriptions where user_id = '00000000-0000-4000-8000-00000000000a'),
  'row now tracks sub_B');
select pg_temp.expect(public.is_pro('00000000-0000-4000-8000-00000000000a'), 'A pro again');
-- While sub_B is entitled, events for another subscription are ignored (duplicate checkout, or a
-- late expiry of sub_A that must not take Pro away).
select pg_temp.expect(
  pg_temp.ev('evt_6', '00000000-0000-4000-8000-00000000000a', 'sub_C', 'active',
             now(), now() + interval '365 days') = 'other_subscription',
  'different subscription ignored while entitled');
select pg_temp.expect(
  pg_temp.ev('evt_7', '00000000-0000-4000-8000-00000000000a', 'sub_A', 'expired',
             now(), null, now()) = 'other_subscription',
  'late event from the old subscription ignored');
select pg_temp.expect(
  (select provider_subscription_id = 'sub_B' and status = 'active'
     from public.subscriptions where user_id = '00000000-0000-4000-8000-00000000000a'),
  'sub_B untouched');

-- Cancel at period end keeps Pro until ends_at; uncancel restores renewal ---------------------------
select pg_temp.expect(
  pg_temp.ev('evt_8', '00000000-0000-4000-8000-00000000000a', 'sub_B', 'cancelled',
             now() + interval '1 second', null, now() + interval '200 days',
             'subscription.canceled', 'standard_1499') = 'applied',
  'cancel applied');
select pg_temp.expect(
  (select cancel_at_period_end and renews_at is null and public.is_pro(user_id)
     from public.subscriptions where user_id = '00000000-0000-4000-8000-00000000000a'),
  'cancelled but still pro until ends_at');
select pg_temp.expect(
  pg_temp.ev('evt_9', '00000000-0000-4000-8000-00000000000a', 'sub_B', 'active',
             now() + interval '2 seconds', now() + interval '200 days', null,
             'subscription.uncanceled', 'standard_1499') = 'applied',
  'uncancel applied');
select pg_temp.expect(
  (select not cancel_at_period_end and ends_at is null and status = 'active'
     from public.subscriptions where user_id = '00000000-0000-4000-8000-00000000000a'),
  'uncancel cleared ends_at');

-- Refund revokes immediately and is sticky for that subscription ------------------------------------
select pg_temp.expect(
  pg_temp.ev('evt_10', '00000000-0000-4000-8000-00000000000a', 'sub_ZZZ', null, null, null, null,
             'order.refunded', null, true) = 'no_subscription',
  'refund for an unrelated subscription does nothing');
select pg_temp.expect(public.is_pro('00000000-0000-4000-8000-00000000000a'), 'still pro');
select pg_temp.expect(
  pg_temp.ev('evt_11', '00000000-0000-4000-8000-00000000000a', 'sub_B', null, null, null, null,
             'order.refunded', null, true) = 'revoked',
  'refund revokes');
select pg_temp.expect(not public.is_pro('00000000-0000-4000-8000-00000000000a'), 'refunded: not pro');
select pg_temp.expect(
  pg_temp.ev('evt_12', '00000000-0000-4000-8000-00000000000a', 'sub_B', 'active',
             now() + interval '1 hour', now() + interval '365 days', null,
             'subscription.updated', 'standard_1499') = 'applied',
  'later update for the refunded subscription is recorded');
select pg_temp.expect(not public.is_pro('00000000-0000-4000-8000-00000000000a'),
  'but cannot restore access');
select pg_temp.expect(
  pg_temp.ev('evt_13', '00000000-0000-4000-8000-00000000000a', 'sub_D', 'active',
             now(), now() + interval '365 days') = 'applied',
  'a new purchase after a refund is honoured');
select pg_temp.expect(
  (select revoked_at is null and public.is_pro(user_id)
     from public.subscriptions where user_id = '00000000-0000-4000-8000-00000000000a'),
  'new subscription clears the revocation');

-- Grace: 3 days after a missed renewal ---------------------------------------------------------------
select pg_temp.expect(
  pg_temp.ev('evt_20', '00000000-0000-4000-8000-00000000000b', 'sub_E', 'past_due',
             now(), now() - interval '2 days') = 'applied', 'past_due applied');
select pg_temp.expect(public.is_pro('00000000-0000-4000-8000-00000000000b'), 'past_due inside grace is pro');
select pg_temp.expect(
  pg_temp.ev('evt_21', '00000000-0000-4000-8000-00000000000b', 'sub_E', 'past_due',
             now() + interval '1 second', now() - interval '4 days') = 'applied', 'past_due later');
select pg_temp.expect(not public.is_pro('00000000-0000-4000-8000-00000000000b'), 'past_due beyond grace is not pro');

-- Unknown provider status is stored as inactive, not rejected by the CHECK --------------------------
select pg_temp.expect(
  pg_temp.ev('evt_22', '00000000-0000-4000-8000-00000000000b', 'sub_E', 'some_future_status',
             now() + interval '2 seconds', now() + interval '365 days') = 'applied', 'unknown status applied');
select pg_temp.expect(
  (select status = 'inactive' and not public.is_pro(user_id)
     from public.subscriptions where user_id = '00000000-0000-4000-8000-00000000000b'),
  'unknown status maps to inactive');

-- Subscription ids cannot be claimed by a second user; unknown users are acknowledged ---------------
select pg_temp.expect(
  pg_temp.ev('evt_30', '00000000-0000-4000-8000-00000000000c', 'sub_D', 'active',
             now(), now() + interval '365 days') = 'subscription_conflict',
  'subscription id owned by another user');
select pg_temp.expect(not public.is_pro('00000000-0000-4000-8000-00000000000c'), 'C not pro');
select pg_temp.expect(
  pg_temp.ev('evt_31', '00000000-0000-4000-8000-0000000000ff', 'sub_X', 'active',
             now(), now() + interval '365 days') = 'unknown_user',
  'unknown user acknowledged');
select pg_temp.expect(
  pg_temp.fails($q$select pg_temp.ev('evt_32', '00000000-0000-4000-8000-00000000000c', 'sub_Y',
    'active', now(), now() + interval '1 day', null, 'subscription.updated', 'gold_plan')$q$)
    like '%unknown plan_code%',
  'plan codes outside the allow-list are refused');
select pg_temp.expect(not exists (select 1 from public.billing_events where event_id = 'evt_32'),
  'a refused event is not recorded, so a retry is processed');

-- Deleting the auth user removes the subscription ----------------------------------------------------
delete from auth.users where id = '00000000-0000-4000-8000-00000000000b';
select pg_temp.expect(
  not exists (select 1 from public.subscriptions where user_id = '00000000-0000-4000-8000-00000000000b'),
  'cascade on user delete');

-- RLS and privileges ---------------------------------------------------------------------------------
insert into public.garmin_connections (user_id, encrypted_tokens)
  values ('00000000-0000-4000-8000-00000000000a', 'sealed');

set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-00000000000c', true);
select pg_temp.expect((select count(*) = 0 from public.subscriptions), 'C sees no subscription rows');
select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-00000000000a', true);
select pg_temp.expect(
  (select count(*) = 1 and bool_and(user_id = '00000000-0000-4000-8000-00000000000a')
     from public.subscriptions),
  'A sees only their own row');
select pg_temp.expect(
  pg_temp.fails($q$insert into public.subscriptions (user_id, tier, status, renews_at)
    values ('00000000-0000-4000-8000-00000000000c', 'pro', 'active', now() + interval '1 year')$q$)
    like '%permission denied%', 'client insert denied');
select pg_temp.expect(
  pg_temp.fails($q$update public.subscriptions set renews_at = now() + interval '10 years'$q$)
    like '%permission denied%', 'client update denied');
select pg_temp.expect(
  pg_temp.fails($q$delete from public.subscriptions$q$) like '%permission denied%', 'client delete denied');
select pg_temp.expect(
  pg_temp.fails($q$select * from public.billing_events$q$) like '%permission denied%',
  'billing_events unreadable');
select pg_temp.expect(
  pg_temp.fails($q$select * from public.garmin_connections$q$) like '%permission denied%',
  'garmin_connections unreadable');
select pg_temp.expect(
  pg_temp.fails($q$select public.is_pro('00000000-0000-4000-8000-00000000000a')$q$)
    like '%permission denied%', 'is_pro is not a client RPC');
select pg_temp.expect(
  pg_temp.fails($q$select public.apply_subscription_event('evt_x', 'subscription.updated',
    '00000000-0000-4000-8000-00000000000a', 'polar', 'sub_H', null, null, 'founding_999', 'active',
    now() + interval '1 year', null, false, now() + interval '1 day')$q$)
    like '%permission denied%', 'apply_subscription_event is not a client RPC');
reset role;

set local role anon;
select pg_temp.expect(
  pg_temp.fails($q$select * from public.subscriptions$q$) like '%permission denied%',
  'anon cannot read subscriptions');
reset role;

-- RLS alone (table grants restored, as on a project where they were never revoked) still denies
-- every client write to subscriptions, and hides the service-only tables.
grant all on public.subscriptions, public.billing_events, public.garmin_connections to authenticated;
set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-00000000000a', true);
select pg_temp.expect(
  pg_temp.fails($q$insert into public.subscriptions (user_id, tier, status, renews_at)
    values ('00000000-0000-4000-8000-00000000000c', 'pro', 'active', now() + interval '1 year')$q$)
    like '%row-level security%', 'RLS denies insert for another user');
select pg_temp.expect(
  pg_temp.fails($q$insert into public.subscriptions (user_id, tier, status, renews_at)
    values ((select auth.uid()), 'pro', 'active', now() + interval '1 year')
    on conflict (user_id) do update set renews_at = excluded.renews_at$q$)
    like '%row-level security%', 'RLS denies upsert of own row');
do $$
declare n integer;
begin
  update public.subscriptions set renews_at = now() + interval '10 years', revoked_at = null;
  get diagnostics n = row_count;
  perform pg_temp.expect(n = 0, 'RLS: update touches no rows');
  delete from public.subscriptions;
  get diagnostics n = row_count;
  perform pg_temp.expect(n = 0, 'RLS: delete touches no rows');
end $$;
select pg_temp.expect((select count(*) = 0 from public.billing_events), 'RLS hides billing_events');
select pg_temp.expect((select count(*) = 0 from public.garmin_connections), 'RLS hides garmin_connections');
reset role;

-- service_role (the Worker) can do its job
set local role service_role;
select pg_temp.expect(public.is_pro('00000000-0000-4000-8000-00000000000a'), 'service_role can call is_pro');
-- Named arguments with JSON-style values, as PostgREST calls it for the Worker (worker/billing/routes.ts).
select pg_temp.expect(
  public.apply_subscription_event(
    p_event_id => 'evt_40',
    p_event_type => 'subscription.updated',
    p_user_id => '00000000-0000-4000-8000-00000000000c',
    p_provider => 'polar',
    p_provider_subscription_id => 'sub_S',
    p_provider_customer_id => 'cus_S',
    p_provider_product_id => 'prod_founding',
    p_plan_code => 'founding_999',
    p_status => 'active',
    p_renews_at => '2099-12-08T03:00:00.000Z',
    p_ends_at => null,
    p_cancel_at_period_end => false,
    p_provider_updated_at => '2026-12-08T03:00:06.000Z',
    p_revoke => false
  ) = 'applied',
  'service_role can apply events');
select pg_temp.expect(
  public.apply_subscription_event(
    p_event_id => 'evt_41',
    p_event_type => 'order.refunded',
    p_user_id => '00000000-0000-4000-8000-00000000000c',
    p_provider => 'polar',
    p_provider_subscription_id => 'sub_S',
    p_provider_customer_id => null,
    p_provider_product_id => null,
    p_plan_code => null,
    p_status => null,
    p_renews_at => null,
    p_ends_at => null,
    p_cancel_at_period_end => false,
    p_provider_updated_at => null,
    p_revoke => true
  ) = 'revoked',
  'refund call shape (nulls for the subscription fields) is accepted');
update public.garmin_connections set token_version = token_version + 1
  where user_id = '00000000-0000-4000-8000-00000000000a' and token_version = 0;
select pg_temp.expect(
  (select token_version = 1 from public.garmin_connections), 'token_version compare-and-swap');
reset role;

-- Advisor-style checks over everything in public -----------------------------------------------------
select pg_temp.expect(
  not exists (
    select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public'
      and not exists (select 1 from unnest(coalesce(p.proconfig, '{}')) c where c like 'search_path=%')
  ), 'every public function pins search_path');
select pg_temp.expect(
  not exists (
    select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public'
      and (has_function_privilege('anon', p.oid, 'execute')
        or has_function_privilege('authenticated', p.oid, 'execute'))
  ), 'no public function is executable by anon or authenticated');
select pg_temp.expect(
  not exists (
    select 1 from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relkind = 'r' and not c.relrowsecurity
  ), 'every public table has RLS enabled');

rollback;
