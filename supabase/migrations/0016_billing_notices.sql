-- ─────────────────────────────────────────────────────────────────────────────
-- 0016 — billing notices: "Pro ends" (E3) and "payment didn't go through" (E4)
-- ─────────────────────────────────────────────────────────────────────────────
--
-- Build plan E3 and E4 (M.D.'s notes in 2.6). docs/editions/stripe.md explains
-- the whole flow.
--
-- A team that cancels stays Pro until the end of the period it paid for: the
-- customer portal only cancels then (stripe.md, setup step 4), and the webhook
-- stores that moment as subscriptions.cancel_at (0015). The app already shows
-- "Pro ends on [date]. Finish these open visits before then:" (B4).
--
-- This adds the reminders: the team's owners and admins get a 'pro_ending'
-- notice 7 days before and 1 day before. M.D. chose (10 November) that they
-- go out as notices: E5 shows notices on the Teams page and its notify-admins
-- function emails each one, with the open visits as they are when it's sent.
-- So this file only decides when; the email arrives with E5.
--
-- queue_billing_notices() does it. Supabase Cron runs it every hour, at seven
-- minutes past (the end of this file sets that up, E3b), and it is safe to run
-- as often as anyone likes:
--
--   Once each. Every notice it adds carries a once_key, unique per team, made
--   from the stage and the end date. Running it again, or two runs at once,
--   adds nothing more. A new end date (un-cancelled, then cancelled for a
--   later period) is a new key, so that one gets its own reminders.
--
--   The stage. 'week' when the end is within 7 days but more than a day away;
--   'day' within the last 24 hours. A team that cancels with three days left
--   gets the week notice at once and the day notice later; one that cancels
--   with hours left gets only the day notice.
--
--   Only teams that are Pro now and will stop being Pro: not comped (Stripe
--   never ends their plan), not one already past its 7 days of a declined
--   card, not one whose end has passed.
--
--   A subscription paused in Stripe ends Pro at subscriptions.paused_until
--   (E6c, 0015), so that's an end date too: the earlier of the two.
--
-- It runs as its owner (the role the cron job runs as), so it needs no
-- SECURITY DEFINER. Nobody else may run it: not anon, not a signed-in user,
-- not the service-role key.
--
-- A declined card (E4). The team stays Pro for 7 days from the first failed
-- payment (subscriptions.past_due_since, 0015), and everyone sees the banner
-- with the deadline (B4). Its owners and admins also get a 'payment_failed'
-- notice on day 0, day 3 and day 6, each carrying when the payment failed and
-- the deadline; E5 emails them. Day 0 goes within the hour (M.D., 10
-- November): the same hourly run, rather than a second way in from the
-- webhook. Stripe's own failed-payment email reaches the payer at once.
--
--   The stage is the latest one reached: 'day0' from the failure, 'day3' from
--   3 days after, 'day6' from 6 days after. Found late (0016 applied on day 4,
--   say), only day 3 goes, not day 0 as well.
--
--   Only while it still matters: the team is past due and still Pro (within
--   its 7 days, not ended), not comped. A payment clears past_due_since, so
--   the rest stop. Declined again later is a new failure time and starts
--   again from day 0.
--
--   Once each, even when the failure time moves. Stripe's subscription event
--   can arrive before the invoice event, and the database then moves
--   past_due_since a little earlier (track_past_due(), 0006), which would be
--   a new once_key. So a notice of the same stage for a failure within 24
--   hours of this one counts as already sent.
--
-- Safe to re-run. Applied by M.D. in the Supabase SQL editor, after 0015.

-- ── Each reminder once ───────────────────────────────────────────────────────
--
-- Notices without a key (packs_removed, invite_cancelled_no_seats) are as
-- before: any number of them.
alter table public.team_notices add column if not exists once_key text;

create unique index if not exists team_notices_once_idx
  on public.team_notices(team_id, once_key) where once_key is not null;

-- ── queue_billing_notices() ──────────────────────────────────────────────────

create or replace function public.queue_billing_notices()
returns jsonb language plpgsql set search_path = public as $$
declare
  v_pro_ending     int;
  v_payment_failed int;
begin
  -- Pro ends at cancel_at, or at paused_until for a subscription paused in
  -- Stripe (E6c), whichever comes first.
  with ending as (
    select s.team_id, least(s.cancel_at, s.paused_until) as ends_at
      from public.subscriptions s
     where s.plan = 'pro'
       and not s.comped
  ),
  due as (
    select e.team_id,
           e.ends_at,
           case when e.ends_at - now() <= interval '1 day' then 'day' else 'week' end as stage
      from ending e
     where e.ends_at is not null
       and e.ends_at > now()
       and e.ends_at - now() <= interval '7 days'
       and public.team_is_pro(e.team_id)
  ),
  added as (
    insert into public.team_notices (team_id, kind, payload, once_key)
    select d.team_id,
           'pro_ending',
           jsonb_build_object('ends_at', d.ends_at, 'stage', d.stage),
           'pro_ending:' || d.stage || ':'
             || to_char(d.ends_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')
      from due d
    on conflict (team_id, once_key) where once_key is not null do nothing
    returning 1
  )
  select count(*) into v_pro_ending from added;

  with due as (
    select s.team_id,
           s.past_due_since,
           case when now() >= s.past_due_since + interval '6 days' then 'day6'
                when now() >= s.past_due_since + interval '3 days' then 'day3'
                else 'day0' end as stage
      from public.subscriptions s
     where s.plan = 'pro'
       and not s.comped
       and s.status = 'past_due'
       and s.past_due_since is not null
       and s.past_due_since <= now()
       and public.team_is_pro(s.team_id)
  ),
  added as (
    insert into public.team_notices (team_id, kind, payload, once_key)
    select d.team_id,
           'payment_failed',
           jsonb_build_object('since', d.past_due_since,
                              'until', d.past_due_since + interval '7 days',
                              'stage', d.stage),
           'payment_failed:' || d.stage || ':'
             || to_char(d.past_due_since at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')
      from due d
     where not exists (
             select 1 from public.team_notices n
              where n.team_id = d.team_id
                and n.kind = 'payment_failed'
                and n.payload->>'stage' = d.stage
                and (n.payload->>'since')::timestamptz > d.past_due_since - interval '1 day'
                and (n.payload->>'since')::timestamptz < d.past_due_since + interval '1 day')
    on conflict (team_id, once_key) where once_key is not null do nothing
    returning 1
  )
  select count(*) into v_payment_failed from added;

  return jsonb_build_object('pro_ending', v_pro_ending, 'payment_failed', v_payment_failed);
end;
$$;

-- The cron job's, as the owner, and nobody else's.
revoke all on function public.queue_billing_notices() from public, anon, authenticated, service_role;

notify pgrst, 'reload schema';

-- ── Every hour (E3b) ─────────────────────────────────────────────────────────
--
-- Supabase Cron is the pg_cron extension. This switches it on if it isn't
-- (the same as Integrations → Cron → Enable), as Supabase's own guide does,
-- and schedules two jobs. cron.schedule() with a name that's already there
-- replaces that job, so re-running this leaves one of each. The jobs run as
-- the role that scheduled them: the SQL editor's, which owns the function.
--
--   pemcora-billing-notices       7 minutes past every hour.
--   pemcora-cron-history-cleanup  pg_cron keeps a row for every run and never
--                                 clears them; this keeps 30 days, daily.
--
-- They're listed under Integrations → Cron → Jobs, each with its History.
--
-- A Postgres without pg_cron (the local test database) skips the scheduling
-- and says so; the function is there either way.
do $$
begin
  if exists (select 1 from pg_available_extensions where name = 'pg_cron') then
    create extension if not exists pg_cron with schema pg_catalog;
    grant usage on schema cron to postgres;
    grant all privileges on all tables in schema cron to postgres;
  end if;

  if exists (select 1 from pg_namespace where nspname = 'cron') then
    perform cron.schedule('pemcora-billing-notices', '7 * * * *',
                          'select public.queue_billing_notices()');
    perform cron.schedule('pemcora-cron-history-cleanup', '23 3 * * *',
                          'delete from cron.job_run_details where end_time < now() - interval ''30 days''');
  else
    raise notice 'pg_cron isn''t available on this database: the billing notices aren''t scheduled.';
  end if;
end;
$$;

-- ─────────────────────────────────────────────────────────────────────────────
-- Verification — nobody_else_can_run true, once_key_unique true,
-- members_cannot_write true, scheduled true, enforced false (until E6).
--
-- scheduled reads cron.job through query_to_xml, so this still runs (and
-- says false) on a database without pg_cron.
-- ─────────────────────────────────────────────────────────────────────────────

select
  not has_function_privilege('anon',          'public.queue_billing_notices()', 'execute')
    and not has_function_privilege('authenticated', 'public.queue_billing_notices()', 'execute')
    and not has_function_privilege('service_role',  'public.queue_billing_notices()', 'execute')
                                                                             as nobody_else_can_run,
  exists (select 1 from pg_indexes
           where schemaname = 'public' and indexname = 'team_notices_once_idx'
             and indexdef ilike '%unique%')                                  as once_key_unique,
  not has_column_privilege('authenticated', 'public.team_notices', 'once_key', 'update')
    and not has_table_privilege('authenticated', 'public.team_notices', 'insert')
                                                                             as members_cannot_write,
  case when to_regclass('cron.job') is null then false
       else (xpath('/row/n/text()', query_to_xml(
              $q$select count(*) as n from cron.job
                  where active
                    and jobname  = 'pemcora-billing-notices'
                    and schedule = '7 * * * *'
                    and command  = 'select public.queue_billing_notices()'$q$,
              false, true, '')))[1]::text = '1'
  end                                                                        as scheduled,
  (select enforce_limits from public.app_settings)                          as enforced;
