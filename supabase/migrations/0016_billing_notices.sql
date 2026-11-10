-- ─────────────────────────────────────────────────────────────────────────────
-- 0016 — billing notices: "Pro ends" a week and a day before (E3)
-- ─────────────────────────────────────────────────────────────────────────────
--
-- Build plan E3 (M.D.'s note in 2.6). docs/editions/stripe.md explains the
-- whole flow.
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
-- queue_billing_notices() does it. It is run every hour by Supabase Cron (the
-- schedule is E3b), and is safe to run as often as anyone likes:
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
-- It runs as its owner (the role the cron job runs as), so it needs no
-- SECURITY DEFINER. Nobody else may run it: not anon, not a signed-in user,
-- not the service-role key.
--
-- E4 adds the declined-card reminders (days 0, 3 and 6) to the same function.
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
  v_pro_ending int;
begin
  with due as (
    select s.team_id,
           s.cancel_at,
           case when s.cancel_at - now() <= interval '1 day' then 'day' else 'week' end as stage
      from public.subscriptions s
     where s.plan = 'pro'
       and not s.comped
       and s.cancel_at is not null
       and s.cancel_at > now()
       and s.cancel_at - now() <= interval '7 days'
       and public.team_is_pro(s.team_id)
  ),
  added as (
    insert into public.team_notices (team_id, kind, payload, once_key)
    select d.team_id,
           'pro_ending',
           jsonb_build_object('ends_at', d.cancel_at, 'stage', d.stage),
           'pro_ending:' || d.stage || ':'
             || to_char(d.cancel_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')
      from due d
    on conflict (team_id, once_key) where once_key is not null do nothing
    returning 1
  )
  select count(*) into v_pro_ending from added;

  return jsonb_build_object('pro_ending', v_pro_ending);
end;
$$;

-- The cron job's, as the owner, and nobody else's.
revoke all on function public.queue_billing_notices() from public, anon, authenticated, service_role;

notify pgrst, 'reload schema';

-- ─────────────────────────────────────────────────────────────────────────────
-- Verification — nobody_else_can_run true, once_key_unique true,
-- members_cannot_write true, enforced false (until E6).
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
  (select enforce_limits from public.app_settings)                          as enforced;
