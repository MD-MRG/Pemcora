-- ─────────────────────────────────────────────────────────────────────────────
-- 0023 — a subscription paused in Stripe keeps the month it paid for
-- ─────────────────────────────────────────────────────────────────────────────
--
-- Build plan 2.6, M.D.'s note of 11 November: a subscription paused in Stripe
-- stays Pro until the end of the billing period it was paused in, then is Free.
-- Found in the test-mode run on 28 December (docs/editions/
-- stripe-dashboard-status.md, test 9).
--
-- Stripe's dashboard has two pauses:
--
--   Pause payment collection. The subscription stays active and its period
--   carries on, so the period end Stripe sends is the paid month's. 0015 had
--   this right, and nothing changes for it.
--
--   Pause subscription, the one the dashboard offers first. The status becomes
--   'paused' and Stripe cuts the period short: the period end it sends is the
--   moment of the pause. 0015 took that as the day Pro ends, so the team was on
--   Free at once and lost its add-on packs, with most of a paid month left.
--
-- Now, for Stripe's own 'paused', Pro ends when the period the team had paid for
-- would have: the period end already on its plan row, from the events before the
-- pause. If a payment was overdue, it ends where the 7 days would have (2.6), so
-- a pause never gives a month nobody paid for. A pause already counted (payment
-- collection paused first, say) keeps its date. A subscription whose first event
-- is a paused one has nothing on the row, and uses what Stripe sends, as before.
--
-- Pemcora can't tell whether Stripe credited the unused days: choose "Don't
-- credit" when pausing, or the customer gets both the days and the money.
--
-- Replaces 0015's apply_billing(), and nothing else in it differs. Re-running
-- 0015 puts its own version back: if you ever re-run an earlier file by itself,
-- run every file after it again too, in order, up to this one.
--
-- A team whose pause was already applied keeps the date it was given, until it's
-- resumed.
--
-- Safe to re-run. Applied by M.D. in the Supabase SQL editor, after 0021. (0022,
-- room photos, was made on another branch; neither needs the other.)

create or replace function public.apply_billing(
  p_event_id           text,
  p_event_type         text,
  p_event_created      timestamptz,
  p_team_id            uuid,
  p_customer_id        text,
  p_subscription_id    text,
  p_status             text,
  p_seats              int         default null,
  p_current_period_end timestamptz default null,
  p_cancel_at          timestamptz default null,
  p_past_due_since     timestamptz default null,
  p_addon_packs        text[]      default '{}',
  p_paused             boolean     default false
)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_sub         public.subscriptions;
  v_type        text;
  v_last        timestamptz;
  v_live        boolean := coalesce(p_status, '') in ('active', 'trialing', 'past_due', 'paused');
  v_paused      boolean := coalesce(p_paused, false) or coalesce(p_status, '') = 'paused';
  v_pro         boolean;
  v_paid_until  timestamptz;
  v_pause_ends  timestamptz;
  v_keep_addons boolean;
  v_wanted      text[];
  v_unknown     text[];
  v_added       text[];
  v_removed     text[];
begin
  if nullif(btrim(coalesce(p_event_id, '')), '') is null
     or nullif(btrim(coalesce(p_event_type, '')), '') is null
     or p_event_created is null
     or nullif(btrim(coalesce(p_subscription_id, '')), '') is null
     or nullif(btrim(coalesce(p_status, '')), '') is null then
    raise exception 'apply_billing needs the event''s id, type and time, the subscription and its status'
      using errcode = '22023';
  end if;

  select account_type into v_type from public.teams where id = p_team_id;

  -- No such team: kept, so a resend changes nothing either.
  if v_type is null then
    insert into public.stripe_events (id, type, created, team_id, subscription_id, outcome, status)
      values (p_event_id, p_event_type, p_event_created, p_team_id, p_subscription_id, 'unknown_team', p_status)
      on conflict (id) do nothing;
    return jsonb_build_object('outcome', case when found then 'unknown_team' else 'duplicate' end);
  end if;

  -- The lock is the one the seat checks take, and it queues two webhooks for
  -- the same team, so the second sees what the first wrote. Every team has a
  -- plan row (provision_team(), 0006); one somehow without gets a Free one.
  select * into v_sub from public.subscriptions where team_id = p_team_id for update;
  if not found then
    insert into public.subscriptions (team_id) values (p_team_id) on conflict (team_id) do nothing;
    select * into v_sub from public.subscriptions where team_id = p_team_id for update;
  end if;

  if exists (select 1 from public.stripe_events where id = p_event_id) then
    return jsonb_build_object('outcome', 'duplicate');
  end if;

  select max(e.created) into v_last
    from public.stripe_events e
   where e.team_id = p_team_id and e.outcome = 'applied';
  -- Older than the last applied, or about a subscription that has already
  -- ended for good (L2): a read taken a moment before Stripe ended it, applied
  -- after, would otherwise bring it back.
  if p_event_created < v_last
     or exists (select 1 from public.stripe_events e
                 where e.subscription_id = p_subscription_id
                   and e.outcome = 'applied'
                   and e.status in ('canceled', 'incomplete_expired')) then
    insert into public.stripe_events (id, type, created, team_id, subscription_id, outcome, status)
      values (p_event_id, p_event_type, p_event_created, p_team_id, p_subscription_id, 'older', p_status);
    return jsonb_build_object('outcome', 'older');
  end if;

  if v_sub.stripe_subscription_id is not null and v_sub.stripe_subscription_id <> p_subscription_id then
    insert into public.stripe_events (id, type, created, team_id, subscription_id, outcome, status)
      values (p_event_id, p_event_type, p_event_created, p_team_id, p_subscription_id, 'other_subscription', p_status);
    return jsonb_build_object('outcome', 'other_subscription');
  end if;

  -- Pro needs a live subscription with its seats in it. Seats are never left
  -- empty on a paid plan: empty is unlimited.
  v_pro := v_live and coalesce(p_seats, 0) >= 1;

  -- When a pause ends Pro: the end of the period it was paused in, from the
  -- first paused event, never later.
  if v_pro and v_paused then
    if p_status = 'paused' then
      -- Stripe's own pause cuts the period short, so the period end it sends is
      -- the moment of the pause. What was paid for is on the plan row, from the
      -- events before it; while a payment is overdue, that's the 7 days.
      if v_sub.stripe_subscription_id = p_subscription_id then
        v_paid_until := least(v_sub.current_period_end, v_sub.past_due_since + interval '7 days');
      end if;
      v_pause_ends := coalesce(v_sub.paused_until, v_paid_until, p_current_period_end, p_event_created);
    else
      -- Only the payments are paused: Stripe's period end is the paid month's.
      -- No period end known means it ends now.
      v_pause_ends := least(coalesce(v_sub.paused_until, 'infinity'::timestamptz),
                            coalesce(p_current_period_end, p_event_created));
    end if;
  end if;

  if v_sub.comped then
    -- Pro for free, permanently: only the Stripe ids change.
    update public.subscriptions
       set stripe_customer_id     = coalesce(nullif(p_customer_id, ''), stripe_customer_id),
           stripe_subscription_id = case when v_live then p_subscription_id end
     where team_id = p_team_id;
  else
    update public.subscriptions
       set plan                   = case when v_pro then 'pro' else 'free' end,
           -- Stripe's 'paused' is kept as active with paused_until (S1).
           status                 = case when not v_pro then 'canceled'
                                         when p_status = 'paused' then 'active'
                                         else p_status end,
           -- Worked out above; empty when it isn't paused, so resuming clears it.
           paused_until           = v_pause_ends,
           seats                  = case when v_pro then p_seats else seats end,
           current_period_end     = p_current_period_end,
           cancel_at              = p_cancel_at,
           -- From the failed invoice if the webhook has it, else this event's
           -- time. track_past_due() only ever moves it earlier, and clears it
           -- when the status isn't past_due.
           past_due_since         = case when v_pro and p_status = 'past_due'
                                         then coalesce(p_past_due_since, p_event_created) end,
           stripe_customer_id     = coalesce(nullif(p_customer_id, ''), stripe_customer_id),
           stripe_subscription_id = case when v_live then p_subscription_id end
     where team_id = p_team_id;
  end if;

  -- ── Add-on packs (D2, E2) ──────────────────────────────────────────────────
  -- They follow Pro as team_is_pro() says, now the plan row is written (M1):
  -- not just a live subscription, but within 7 days of a declined card and
  -- not paused past its date.
  v_keep_addons := v_live and v_type = 'provider' and (v_sub.comped or public.team_is_pro(p_team_id));

  select coalesce(array_agg(distinct w order by w), '{}')
    into v_unknown
    from unnest(coalesce(p_addon_packs, '{}')) w
   where w = 'core' or not exists (select 1 from public.packs p where p.id = w);

  v_wanted := case when v_keep_addons then
                (select coalesce(array_agg(distinct w order by w), '{}')
                   from unnest(coalesce(p_addon_packs, '{}')) w
                  where w <> 'core' and exists (select 1 from public.packs p where p.id = w))
              else '{}' end;

  -- Gone: waits for a visit being saved under the pack (gate_visit_pack()
  -- holds a share lock on the row), then takes it away.
  with gone as (
    delete from public.team_packs
     where team_id = p_team_id and source = 'addon' and not (pack_id = any (v_wanted))
    returning pack_id
  )
  select coalesce(array_agg(pack_id order by pack_id), '{}') into v_removed from gone;

  -- New: a pack the team already holds as its starter or granted free stays as it is.
  with added as (
    insert into public.team_packs (team_id, pack_id, source)
    select p_team_id, w, 'addon' from unnest(v_wanted) w
    on conflict (team_id, pack_id) do nothing
    returning pack_id
  )
  select coalesce(array_agg(pack_id order by pack_id), '{}') into v_added from added;

  -- As choose_starter_pack() does: an empty template row for each of the new
  -- pack's workflows, which the app seeds from src/data/ on first read.
  insert into public.team_templates (team_id, kind)
    select p_team_id, w.id from public.workflows w where w.pack_id = any (v_added)
    on conflict (team_id, kind) do nothing;

  if cardinality(v_removed) > 0 then
    insert into public.team_notices (team_id, kind, payload)
      values (p_team_id, 'packs_removed', jsonb_build_object(
        'packs',  to_jsonb(v_removed),
        'reason', case when v_keep_addons then 'addon_cancelled' else 'subscription_ended' end));
  end if;

  insert into public.stripe_events (id, type, created, team_id, subscription_id, outcome, status)
    values (p_event_id, p_event_type, p_event_created, p_team_id, p_subscription_id, 'applied', p_status);

  return jsonb_build_object(
    'outcome',        'applied',
    'is_pro',         public.team_is_pro(p_team_id),
    'packs_added',    to_jsonb(v_added),
    'packs_removed',  to_jsonb(v_removed),
    'unknown_packs',  to_jsonb(v_unknown));
end;
$$;

-- The webhook's key, and nobody else's.
revoke all     on function public.apply_billing(text, text, timestamptz, uuid, text, text, text, int,
                                                 timestamptz, timestamptz, timestamptz, text[], boolean)
  from public, anon, authenticated;
grant  execute on function public.apply_billing(text, text, timestamptz, uuid, text, text, text, int,
                                                 timestamptz, timestamptz, timestamptz, text[], boolean)
  to service_role;

notify pgrst, 'reload schema';

-- ─────────────────────────────────────────────────────────────────────────────
-- Verification — webhook_can_call true, others_cannot_call true, one_shape true,
-- pause_keeps_paid_month true, enforced false (until E6).
-- ─────────────────────────────────────────────────────────────────────────────

select
  has_function_privilege('service_role',
    'public.apply_billing(text, text, timestamptz, uuid, text, text, text, int, timestamptz, timestamptz, timestamptz, text[], boolean)',
    'execute')                                                               as webhook_can_call,
  not has_function_privilege('authenticated',
    'public.apply_billing(text, text, timestamptz, uuid, text, text, text, int, timestamptz, timestamptz, timestamptz, text[], boolean)',
    'execute')
    and not has_function_privilege('anon',
    'public.apply_billing(text, text, timestamptz, uuid, text, text, text, int, timestamptz, timestamptz, timestamptz, text[], boolean)',
    'execute')                                                               as others_cannot_call,
  (select count(*) from pg_proc
    where proname = 'apply_billing' and pronamespace = 'public'::regnamespace) = 1
                                                                             as one_shape,
  pg_get_functiondef('public.apply_billing(text, text, timestamptz, uuid, text, text, text, int, timestamptz, timestamptz, timestamptz, text[], boolean)'::regprocedure)
    like '%v_paid_until%'                                                    as pause_keeps_paid_month,
  (select enforce_limits from public.app_settings)                          as enforced;
