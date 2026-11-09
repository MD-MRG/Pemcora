-- ─────────────────────────────────────────────────────────────────────────────
-- 0015 — billing: the one function the Stripe webhook calls
-- ─────────────────────────────────────────────────────────────────────────────
--
-- Build plan E1a (and E2's rule for add-ons). docs/editions/stripe.md explains
-- the whole flow.
--
-- When Stripe tells Pemcora something changed (paid, card declined, seats
-- changed, cancelled, ended), the stripe-webhook Edge Function (E1b) checks
-- Stripe's signature, reads the subscription as it is now, and calls
--
--     apply_billing(event id, event type, event time, team, customer,
--                   subscription, Stripe's status, seats, period end,
--                   cancel_at, past_due_since, add-on packs)
--
-- with the service-role key. It is the only way billing reaches the database:
--
--   Service-role only. On the live project service_role holds no privilege on
--   any table in public (found in D3b, 0012). Rather than grant it the tables,
--   it may run this one SECURITY DEFINER function, and nobody else may: not
--   anon, not a signed-in user. No client can make its own team Pro.
--
--   Each event once. Stripe can send the same event more than once. Every
--   event's id is kept in stripe_events, and an id already there changes
--   nothing.
--
--   Never backwards. Stripe doesn't promise to send events in order. An event
--   made earlier than the last one applied to that team changes nothing, so a
--   late "card declined" can't undo the payment that followed it. Stripe times
--   events to the second, and two events of the same second are both applied:
--   the webhook reads the subscription fresh each time, so either one carries
--   the newest state.
--
--   One subscription per team. An event about a subscription other than the
--   one on record (a second Checkout paid in another tab, say) changes nothing
--   and is kept as 'other_subscription', for M.D. to refund. When the one on
--   record ends, it's cleared, and the team's next subscription is taken up.
--
--   Comped teams stay comped. Their plan row (Pro, unlimited, permanently) is
--   never changed by Stripe. Only the Stripe ids and any add-on packs are.
--
--   Add-ons need Pro (decision D2). While the subscription is live and has its
--   Pro seats, the team's add-on packs are exactly those it pays for. When an
--   add-on is dropped, or Pro ends, those rows go and the owners and admins get
--   a 'packs_removed' notice (E2), its reason 'addon_cancelled' or
--   'subscription_ended'. A starter or comped pack is never touched,
--   nor are members, photos or visits. A landlord or agency team holds no packs.
--
-- Stripe's statuses: active, trialing and past_due are live; anything else
-- (canceled, unpaid, incomplete, incomplete_expired, paused, or one Stripe adds
-- later) is not, and the team is on Free. past_due keeps Pro for 7 days from
-- the first failed payment (team_is_pro(), 0006); track_past_due() keeps that
-- clock from moving later, and a status that isn't past_due clears it.
--
-- Safe to re-run. Applied by M.D. in the Supabase SQL editor, after 0014.

-- ── The events applied, kept so each applies once ────────────────────────────
--
--   outcome  applied            it changed the team's billing
--            older              made before the last one applied to the team
--            other_subscription about a subscription that isn't the team's
--            unknown_team       no such team (or none named)
--
-- No team foreign key: a deleted team's events stay, and an event naming no
-- team is kept too.
create table if not exists public.stripe_events (
  id              text primary key,
  type            text not null,
  created         timestamptz not null,
  team_id         uuid,
  subscription_id text,
  outcome         text not null
                    check (outcome in ('applied', 'older', 'other_subscription', 'unknown_team')),
  processed_at    timestamptz not null default now()
);
create index if not exists stripe_events_team_idx
  on public.stripe_events(team_id, created desc) where outcome = 'applied';

-- Nobody reads or writes it but apply_billing(). M.D. reads it in the SQL editor.
alter table public.stripe_events enable row level security;
revoke all on table public.stripe_events from public, anon, authenticated, service_role;

-- ── apply_billing() ──────────────────────────────────────────────────────────

drop function if exists public.apply_billing(text, text, timestamptz, uuid, text, text, text, int,
                                             timestamptz, timestamptz, timestamptz, text[]);

create function public.apply_billing(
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
  p_addon_packs        text[]      default '{}'
)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_sub         public.subscriptions;
  v_type        text;
  v_last        timestamptz;
  v_live        boolean := coalesce(p_status, '') in ('active', 'trialing', 'past_due');
  v_pro         boolean;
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
    insert into public.stripe_events (id, type, created, team_id, subscription_id, outcome)
      values (p_event_id, p_event_type, p_event_created, p_team_id, p_subscription_id, 'unknown_team')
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
  if p_event_created < v_last then
    insert into public.stripe_events (id, type, created, team_id, subscription_id, outcome)
      values (p_event_id, p_event_type, p_event_created, p_team_id, p_subscription_id, 'older');
    return jsonb_build_object('outcome', 'older');
  end if;

  if v_sub.stripe_subscription_id is not null and v_sub.stripe_subscription_id <> p_subscription_id then
    insert into public.stripe_events (id, type, created, team_id, subscription_id, outcome)
      values (p_event_id, p_event_type, p_event_created, p_team_id, p_subscription_id, 'other_subscription');
    return jsonb_build_object('outcome', 'other_subscription');
  end if;

  -- Pro needs a live subscription with its seats in it. Seats are never left
  -- empty on a paid plan: empty is unlimited.
  v_pro := v_live and coalesce(p_seats, 0) >= 1;

  if v_sub.comped then
    -- Pro for free, permanently: only the Stripe ids change.
    update public.subscriptions
       set stripe_customer_id     = coalesce(nullif(p_customer_id, ''), stripe_customer_id),
           stripe_subscription_id = case when v_live then p_subscription_id end
     where team_id = p_team_id;
  else
    update public.subscriptions
       set plan                   = case when v_pro then 'pro' else 'free' end,
           status                 = case when v_pro then p_status else 'canceled' end,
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
  v_keep_addons := v_live and (v_pro or v_sub.comped) and v_type = 'provider';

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

  insert into public.stripe_events (id, type, created, team_id, subscription_id, outcome)
    values (p_event_id, p_event_type, p_event_created, p_team_id, p_subscription_id, 'applied');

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
                                                 timestamptz, timestamptz, timestamptz, text[])
  from public, anon, authenticated;
grant  execute on function public.apply_billing(text, text, timestamptz, uuid, text, text, text, int,
                                                 timestamptz, timestamptz, timestamptz, text[])
  to service_role;

notify pgrst, 'reload schema';

-- ─────────────────────────────────────────────────────────────────────────────
-- Verification — webhook_can_call true, others_cannot_call true,
-- events_closed true, enforced false (until E6).
-- ─────────────────────────────────────────────────────────────────────────────

select
  has_function_privilege('service_role',
    'public.apply_billing(text, text, timestamptz, uuid, text, text, text, int, timestamptz, timestamptz, timestamptz, text[])',
    'execute')                                                               as webhook_can_call,
  not has_function_privilege('authenticated',
    'public.apply_billing(text, text, timestamptz, uuid, text, text, text, int, timestamptz, timestamptz, timestamptz, text[])',
    'execute')
    and not has_function_privilege('anon',
    'public.apply_billing(text, text, timestamptz, uuid, text, text, text, int, timestamptz, timestamptz, timestamptz, text[])',
    'execute')                                                               as others_cannot_call,
  not has_table_privilege('authenticated', 'public.stripe_events', 'select')
    and not has_table_privilege('anon', 'public.stripe_events', 'select')
    and not has_table_privilege('service_role', 'public.stripe_events', 'select')
                                                                             as events_closed,
  (select enforce_limits from public.app_settings)                          as enforced;
