-- Wayline Pro: subscriptions (source of truth for entitlements) and the webhook event log.
-- Plan: docs/plans/cloudflare-and-pro-plan.md, Part B 3.2 as amended by A5.2 to A5.4.
--
-- Writes happen only through public.apply_subscription_event(), called by the Worker's billing
-- webhook with the service-role key. Clients can read their own subscriptions row and nothing else.

-- 1. Subscriptions ---------------------------------------------------------------------------

create table if not exists public.subscriptions (
  user_id uuid primary key references auth.users (id) on delete cascade,
  tier text not null default 'free' check (tier in ('free', 'pro')),
  plan_code text not null default 'free'
    check (plan_code in ('free', 'founding_999', 'standard_1499')),
  -- Provider statuses are normalised by the Worker; anything it does not recognise is stored as
  -- 'inactive' (not entitled) instead of failing this CHECK (A5.2).
  status text not null default 'inactive'
    check (status in (
      'inactive', 'active', 'on_trial', 'past_due', 'paused', 'cancelled', 'expired', 'unpaid'
    )),
  provider text not null default 'polar',
  provider_customer_id text,
  provider_subscription_id text unique,
  provider_product_id text,
  -- Next renewal (end of the paid period) while the subscription renews; for past_due, the moment
  -- the renewal payment failed. Null once cancelled.
  renews_at timestamptz,
  -- When access ends: set for a subscription cancelled at period end, and for an ended one.
  ends_at timestamptz,
  cancel_at_period_end boolean not null default false,
  -- Provider-side timestamp of the last applied event; the ordering guard (A5.3).
  provider_updated_at timestamptz,
  -- Set when the paying order is refunded. Sticky for this provider_subscription_id: later events
  -- for the same subscription cannot restore access; only a new subscription clears it.
  revoked_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.subscriptions enable row level security;

drop policy if exists "Users read own subscription" on public.subscriptions;
create policy "Users read own subscription"
  on public.subscriptions for select
  to authenticated
  using ((select auth.uid()) = user_id);

-- Defence in depth on top of RLS (which has no write policy): clients hold SELECT only.
revoke all on table public.subscriptions from anon, authenticated;
grant select on table public.subscriptions to authenticated;
grant all on table public.subscriptions to service_role;

-- 2. Webhook idempotency log ---------------------------------------------------------------------

create table if not exists public.billing_events (
  event_id text primary key, -- Standard Webhooks `webhook-id`
  event_type text not null,
  provider text not null default 'polar',
  user_id uuid,
  provider_subscription_id text,
  result text not null default 'pending',
  processed_at timestamptz not null default now()
);

alter table public.billing_events enable row level security;
-- No policies: service_role only. (The advisor's informational "RLS enabled, no policy" note on
-- this table is intended.)
revoke all on table public.billing_events from anon, authenticated;
grant all on table public.billing_events to service_role;

-- 3. Entitlement rule (A5.4) ---------------------------------------------------------------------

-- The one definition of "entitled", shared by is_pro() and apply_subscription_event(), and mirrored
-- in worker/billing/entitlementRule.ts (keep the two in step; both have a rule-table test).
--   active / on_trial / past_due : until renews_at + 3 days (grace for webhook lag and dunning)
--   cancelled                    : until ends_at
--   anything else, a null date, or a refunded (revoked) subscription: not entitled
create or replace function public.subscription_entitled(
  p_tier text,
  p_status text,
  p_renews_at timestamptz,
  p_ends_at timestamptz,
  p_revoked_at timestamptz,
  p_now timestamptz
)
returns boolean
language sql
stable
set search_path = ''
as $$
  select coalesce(
    p_tier = 'pro'
    and p_revoked_at is null
    and (
      (p_status in ('active', 'on_trial', 'past_due') and p_renews_at + interval '3 days' > p_now)
      or (p_status = 'cancelled' and p_ends_at > p_now)
    ),
    false
  );
$$;

create or replace function public.is_pro(uid uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.subscriptions s
    where s.user_id = uid
      and public.subscription_entitled(
        s.tier, s.status, s.renews_at, s.ends_at, s.revoked_at, now()
      )
  );
$$;

-- 4. Applying webhook events (A5.3) --------------------------------------------------------------

-- One transaction per webhook delivery: the idempotency insert, the ordering guard and the write
-- commit or roll back together. Returns what it did:
--   applied             row inserted or updated
--   duplicate           this webhook-id was already processed (nothing changed)
--   stale               event is not newer than the stored provider_updated_at (nothing changed)
--   other_subscription  event is for a different subscription and may not replace the stored one
--   subscription_conflict  that subscription id already belongs to another user
--   unknown_user        no such auth user (deleted account)
--   revoked             refund recorded; access removed for this subscription
--   no_subscription     refund for a subscription that is not the stored one
create or replace function public.apply_subscription_event(
  p_event_id text,
  p_event_type text,
  p_user_id uuid,
  p_provider text,
  p_provider_subscription_id text,
  p_provider_customer_id text,
  p_provider_product_id text,
  p_plan_code text,
  p_status text,
  p_renews_at timestamptz,
  p_ends_at timestamptz,
  p_cancel_at_period_end boolean,
  p_provider_updated_at timestamptz,
  p_revoke boolean default false
)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.subscriptions%rowtype;
  v_found boolean;
  v_status text;
  v_result text;
  v_inserted integer;
  v_incoming_entitled boolean;
begin
  if coalesce(p_event_id, '') = '' or coalesce(p_event_type, '') = '' or p_user_id is null
     or coalesce(p_provider_subscription_id, '') = '' then
    raise exception 'apply_subscription_event: event id, type, user and subscription are required'
      using errcode = '22023';
  end if;
  if not coalesce(p_revoke, false) then
    if p_plan_code is null or p_plan_code not in ('founding_999', 'standard_1499') then
      raise exception 'apply_subscription_event: unknown plan_code %', p_plan_code
        using errcode = '22023';
    end if;
    if p_provider_updated_at is null then
      raise exception 'apply_subscription_event: provider_updated_at is required'
        using errcode = '22023';
    end if;
  end if;

  -- Idempotency: the second delivery of a webhook-id blocks here until the first commits, then
  -- conflicts and returns.
  insert into public.billing_events (event_id, event_type, provider, user_id, provider_subscription_id)
  values (p_event_id, p_event_type, coalesce(p_provider, 'polar'), p_user_id, p_provider_subscription_id)
  on conflict (event_id) do nothing;
  get diagnostics v_inserted = row_count;
  if v_inserted = 0 then
    return 'duplicate';
  end if;

  -- Serialise all events for one user (two different webhook-ids can arrive at once).
  perform pg_advisory_xact_lock(hashtextextended('wayline.subscription:' || p_user_id::text, 0));

  -- Unknown provider statuses are stored as not-entitled instead of failing the CHECK.
  v_status := case
    when p_status in ('inactive', 'active', 'on_trial', 'past_due', 'paused', 'cancelled', 'expired', 'unpaid')
      then p_status
    else 'inactive'
  end;

  select * into v_row from public.subscriptions s where s.user_id = p_user_id for update;
  v_found := found;

  if not exists (select 1 from auth.users u where u.id = p_user_id) then
    v_result := 'unknown_user';

  elsif coalesce(p_revoke, false) then
    if v_found and v_row.provider_subscription_id = p_provider_subscription_id then
      update public.subscriptions s
        set revoked_at = coalesce(s.revoked_at, now()), updated_at = now()
        where s.user_id = p_user_id;
      v_result := 'revoked';
    else
      v_result := 'no_subscription';
    end if;

  elsif exists (
    select 1 from public.subscriptions s
    where s.provider_subscription_id = p_provider_subscription_id and s.user_id <> p_user_id
  ) then
    v_result := 'subscription_conflict';

  elsif not v_found then
    insert into public.subscriptions (
      user_id, tier, plan_code, status, provider, provider_customer_id, provider_subscription_id,
      provider_product_id, renews_at, ends_at, cancel_at_period_end, provider_updated_at
    ) values (
      p_user_id, 'pro', p_plan_code, v_status, coalesce(p_provider, 'polar'), p_provider_customer_id,
      p_provider_subscription_id, p_provider_product_id, p_renews_at, p_ends_at,
      coalesce(p_cancel_at_period_end, false), p_provider_updated_at
    );
    v_result := 'applied';

  elsif v_row.provider_subscription_id is distinct from p_provider_subscription_id then
    -- A different subscription (duplicate checkout, or a late event from an old one). It may
    -- replace the stored subscription only when that one no longer grants access and this one does.
    v_incoming_entitled := public.subscription_entitled(
      'pro', v_status, p_renews_at, p_ends_at, null, now()
    );
    if v_incoming_entitled and not public.subscription_entitled(
      v_row.tier, v_row.status, v_row.renews_at, v_row.ends_at, v_row.revoked_at, now()
    ) then
      update public.subscriptions s set
        tier = 'pro',
        plan_code = p_plan_code,
        status = v_status,
        provider = coalesce(p_provider, 'polar'),
        provider_customer_id = p_provider_customer_id,
        provider_subscription_id = p_provider_subscription_id,
        provider_product_id = p_provider_product_id,
        renews_at = p_renews_at,
        ends_at = p_ends_at,
        cancel_at_period_end = coalesce(p_cancel_at_period_end, false),
        provider_updated_at = p_provider_updated_at,
        revoked_at = null,
        updated_at = now()
      where s.user_id = p_user_id;
      v_result := 'applied';
    else
      v_result := 'other_subscription';
    end if;

  elsif v_row.provider_updated_at is not null and p_provider_updated_at <= v_row.provider_updated_at then
    -- Monotonic guard: a late created/updated event cannot resurrect an expired subscription.
    v_result := 'stale';

  else
    update public.subscriptions s set
      tier = 'pro',
      plan_code = p_plan_code,
      status = v_status,
      provider_customer_id = coalesce(p_provider_customer_id, s.provider_customer_id),
      provider_product_id = coalesce(p_provider_product_id, s.provider_product_id),
      renews_at = p_renews_at,
      ends_at = p_ends_at,
      cancel_at_period_end = coalesce(p_cancel_at_period_end, false),
      provider_updated_at = p_provider_updated_at,
      updated_at = now()
      -- revoked_at is deliberately left alone: a refund is final for this subscription id.
    where s.user_id = p_user_id;
    v_result := 'applied';
  end if;

  update public.billing_events e set result = v_result where e.event_id = p_event_id;
  return v_result;
end;
$$;

-- Supabase grants EXECUTE on new public functions to anon and authenticated by default. None of
-- these is part of the client API.
revoke all on function public.subscription_entitled(text, text, timestamptz, timestamptz, timestamptz, timestamptz)
  from public, anon, authenticated;
revoke all on function public.is_pro(uuid) from public, anon, authenticated;
revoke all on function public.apply_subscription_event(
  text, text, uuid, text, text, text, text, text, text, timestamptz, timestamptz, boolean, timestamptz, boolean
) from public, anon, authenticated;

grant execute on function public.subscription_entitled(text, text, timestamptz, timestamptz, timestamptz, timestamptz)
  to service_role;
grant execute on function public.is_pro(uuid) to service_role;
grant execute on function public.apply_subscription_event(
  text, text, uuid, text, text, text, text, text, text, timestamptz, timestamptz, boolean, timestamptz, boolean
) to service_role;
