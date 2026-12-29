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
-- Stripe's statuses: active, trialing, past_due and paused are live; anything
-- else (canceled, unpaid, incomplete, incomplete_expired, or one Stripe adds
-- later) is not, and the team is on Free. past_due keeps Pro for 7 days from
-- the first failed payment (team_is_pro()); track_past_due() keeps that clock
-- from moving later, and a status that isn't past_due clears it.
--
-- Changed by E6c, from the pre-E6 security review (build plan E6), while this
-- file is still unapplied:
--
--   Add-ons follow Pro (M1). A team keeps its add-on packs only while it is Pro
--   as team_is_pro() says, not merely while its subscription is live: past
--   day 7 of a declined card, or paused past its date, the next event removes
--   them, with the 'packs_removed' notice ('subscription_ended': Pro ended).
--   gate_visit_pack() asks the same of an add-on at the moment a visit starts,
--   so nothing waits for that event.
--
--   An ended subscription stays ended (L2). Stripe's canceled and
--   incomplete_expired are final. Each applied event keeps the status it
--   applied, and a later event about a subscription already applied as final
--   (a stale read of the same second, say) is kept as 'older' and changes
--   nothing.
--
--   Paused (S1, M.D.'s note in 2.6). A subscription paused in Stripe
--   (pause_collection set, which leaves the status 'active', or Stripe's own
--   'paused' status) stays Pro until the end of the period it was paused in,
--   then is Free. subscriptions.paused_until holds that end. Stripe keeps
--   rolling periods over while paused, so it's set by the first paused event
--   and never moves later, as past_due_since; resuming clears it. Stripe's
--   'paused' is kept as 'active' with paused_until, since the plan row's
--   statuses are 0006's.
--
-- Safe to re-run. Applied by M.D. in the Supabase SQL editor, after 0014.
--
-- It replaces 0006's team_is_pro() and gate_visit_pack(). Re-running an
-- earlier file by itself puts its own version back (a pause no longer ends
-- Pro, an add-on no longer needs it): if you ever do, run every file after it
-- again too, in order, up to 0023 (E6j, from the E6i re-check's S3; E6k).

-- ── Paused (S1) ──────────────────────────────────────────────────────────────
alter table public.subscriptions add column if not exists paused_until timestamptz;

-- 0006's, now ending Pro at paused_until as well.
create or replace function public.team_is_pro(_team_id uuid)
returns boolean language sql security definer stable set search_path = public as $$
  select coalesce((
    select s.plan = 'pro'
       and (s.status in ('active', 'trialing')
            or (s.status = 'past_due'
                and s.past_due_since is not null
                and now() < s.past_due_since + interval '7 days'))
       and (s.cancel_at is null or now() < s.cancel_at)
       and (s.paused_until is null or now() < s.paused_until)
      from public.subscriptions s
     where s.team_id = _team_id
  ), false);
$$;
revoke execute on function public.team_is_pro(uuid) from public, anon, authenticated;

-- ── An add-on needs Pro when a visit starts (M1) ─────────────────────────────
--
-- 0006's gate, with one more question: a pack held as an add-on counts only
-- while the team is Pro. A comped team is Pro. A starter or comped pack is as
-- before.
create or replace function public.gate_visit_pack()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  v_pack   text;
  v_label  text;
  v_source text;
begin
  select w.pack_id, p.label into v_pack, v_label
    from public.workflows w
    join public.packs p on p.id = w.pack_id
   where w.id = new.kind;

  if v_pack is null then
    raise exception 'There is no workflow called "%"', new.kind;
  end if;

  -- Read under a share lock on the pack row this visit relies on.
  -- choose_starter_pack() locks the same row before it looks for visits, and
  -- the webhook's delete of an add-on waits for it too, so neither can pass a
  -- visit that is being saved under the pack it is taking away.
  if v_pack <> 'core' then
    select p.source into v_source from public.team_packs p
     where p.team_id = new.team_id and p.pack_id = v_pack
       for share;
    if public.limits_enforced()
       and (v_source is null or (v_source = 'addon' and not public.team_is_pro(new.team_id))) then
      raise exception 'This team does not have the % pack', v_label
        using errcode = 'PT402', hint = 'upgrade';
    end if;
  end if;

  -- Not behind the switch: an honest date matters on a compliance report
  -- whether or not anybody is paying. Old work coming in through the import
  -- window may carry any past date, never a future one. A visit started in the
  -- last 7 days is today's work, window or not, and is held to the last 7 days.
  if public.import_window_open(new.team_id) and new.started_at < now() - interval '7 days' then
    if new.completed_at is not null then
      perform public.check_visit_not_future('The visit''s completion date', new.completed_at);
    end if;
  else
    perform public.check_visit_date('The visit''s start date', new.started_at);
    if new.completed_at is not null then
      perform public.check_visit_date('The visit''s completion date', new.completed_at);
    end if;
  end if;
  perform public.check_visit_order(new.started_at, new.completed_at);

  -- The database's record of when the visit was first completed, never the
  -- client's.
  new.first_completed_at := new.completed_at;
  new.completion_recorded_at := case when new.completed_at is not null then now() end;
  return new;
end;
$$;
revoke execute on function public.gate_visit_pack() from public, anon, authenticated;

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

-- Stripe's status as the event gave it (L2): an applied 'canceled' or
-- 'incomplete_expired' ends that subscription for good.
alter table public.stripe_events add column if not exists status text;
create index if not exists stripe_events_ended_idx
  on public.stripe_events(subscription_id)
  where outcome = 'applied' and status in ('canceled', 'incomplete_expired');

-- Nobody reads or writes it but apply_billing(). M.D. reads it in the SQL editor.
alter table public.stripe_events enable row level security;
revoke all on table public.stripe_events from public, anon, authenticated, service_role;

-- ── apply_billing() ──────────────────────────────────────────────────────────

-- E6c added p_paused; the old shape goes, so there's only ever one.
drop function if exists public.apply_billing(text, text, timestamptz, uuid, text, text, text, int,
                                             timestamptz, timestamptz, timestamptz, text[]);
drop function if exists public.apply_billing(text, text, timestamptz, uuid, text, text, text, int,
                                             timestamptz, timestamptz, timestamptz, text[], boolean);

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
           -- The end of the period it was paused in: from the first paused
           -- event, never later; cleared on resuming. No period end known
           -- means it ends now.
           paused_until           = case when v_pro and v_paused
                                         then least(coalesce(paused_until, 'infinity'::timestamptz),
                                                    coalesce(p_current_period_end, p_event_created)) end,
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
-- Verification — webhook_can_call true, others_cannot_call true,
-- events_closed true, one_shape true, paused_ends_pro true, enforced false
-- (until E6).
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
  not has_table_privilege('authenticated', 'public.stripe_events', 'select')
    and not has_table_privilege('anon', 'public.stripe_events', 'select')
    and not has_table_privilege('service_role', 'public.stripe_events', 'select')
                                                                             as events_closed,
  (select count(*) from pg_proc
    where proname = 'apply_billing' and pronamespace = 'public'::regnamespace) = 1
                                                                             as one_shape,
  pg_get_functiondef('public.team_is_pro(uuid)'::regprocedure) like '%paused_until%'
                                                                             as paused_ends_pro,
  (select enforce_limits from public.app_settings)                          as enforced;
