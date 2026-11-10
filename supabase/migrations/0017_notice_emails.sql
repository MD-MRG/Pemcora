-- ─────────────────────────────────────────────────────────────────────────────
-- 0017 — notice emails: every team notice emailed to its owners and admins (E5)
-- ─────────────────────────────────────────────────────────────────────────────
--
-- Build plan E5 (M.D.'s note in 2.7). docs/editions/stripe.md explains the
-- billing ones.
--
-- A team's owners and admins get notices (team_notices): an invitation
-- cancelled because the seats ran out (0006), a client turning off re-check
-- reminders (0007), add-on packs removed (0015), Pro ending and a payment that
-- didn't go through (0016). The Teams page lists them (E5c). Each one is also
-- emailed to the team's owners and admins, by the notify-admins Edge Function
-- (E5b). M.D. chose (10 November):
--
--   A sweep every 5 minutes. Supabase Cron calls notify-admins, which takes
--   the notices not emailed yet, emails them and says how each went. One that
--   failed (the email service down, say) is tried again later, up to 5 times,
--   waiting longer each time. So an email can be up to 5 minutes late, but
--   isn't lost.
--
--   Only new notices. Every notice already there when this file is first
--   applied is marked 'skipped': it shows on the Teams page and isn't emailed.
--   Re-running the file doesn't skip anything more.
--
-- The function holds the service-role key, which on the live project has no
-- privilege on any table (0012, 0015). It reaches the notices through two
-- SECURITY DEFINER functions only it may run:
--
--   claim_notice_emails()  takes up to 25 notices due an email, oldest first,
--                          and holds them for 10 minutes so two runs never
--                          take the same one. For each: the notice, its team,
--                          the owners' and admins' confirmed email addresses,
--                          and, for 'pro_ending', the team's open visits as
--                          they are now ("Finish these open visits before
--                          then").
--   finish_notice_email()  says how it went: 'sent', 'no_recipients' (nobody
--                          to email: kept as skipped) or 'failed' (tried again
--                          later, then given up after the 5th try).
--
-- Cron calls the function with a shared secret, kept in Supabase Vault as
-- 'notify_admins_secret' and given to the function as NOTIFY_ADMINS_SECRET.
-- This file makes the secret (random) the first time; M.D. copies it into the
-- function's secrets (stripe.md setup). The function is deployed with
-- --no-verify-jwt and refuses any call without the secret.
--
-- Safe to re-run. Applied by M.D. in the Supabase SQL editor, after 0016.

-- ── What's been emailed ──────────────────────────────────────────────────────
--
--   email_status  pending  due an email (every new notice)
--                 sent     emailed, at emailed_at
--                 skipped  there before this file, or nobody to email
--                 gave_up  failed 5 times; email_error says why
--
-- Added with 'skipped' so the notices already there are skipped, then the
-- default becomes 'pending' for every notice after. Only when the column is
-- first added: a re-run skips nothing.
do $$
begin
  if not exists (select 1 from information_schema.columns
                  where table_schema = 'public' and table_name = 'team_notices'
                    and column_name = 'email_status') then
    alter table public.team_notices
      add column email_status text not null default 'skipped'
        check (email_status in ('pending', 'sent', 'skipped', 'gave_up'));
    alter table public.team_notices alter column email_status set default 'pending';
  end if;
end;
$$;

alter table public.team_notices add column if not exists email_tries         int not null default 0;
alter table public.team_notices add column if not exists email_claimed_until timestamptz;
alter table public.team_notices add column if not exists emailed_at          timestamptz;
alter table public.team_notices add column if not exists email_error         text;

create index if not exists team_notices_email_due_idx
  on public.team_notices(created_at) where email_status = 'pending';

-- Members still read their team's notices (owners and admins, 0006) and may
-- set read_at only; nobody but the two functions below changes these.

-- ── claim_notice_emails() ────────────────────────────────────────────────────

create or replace function public.claim_notice_emails(p_limit int default 25)
returns table (
  notice_id    uuid,
  kind         text,
  payload      jsonb,
  created_at   timestamptz,
  tries        int,
  team_id      uuid,
  team_name    text,
  account_type text,
  recipients   text[],
  open_visits  jsonb
)
language sql security definer set search_path = public as $$
  with picked as (
    select n.id
      from public.team_notices n
     where n.email_status = 'pending'
       and (n.email_claimed_until is null or n.email_claimed_until <= now())
     order by n.created_at
     limit greatest(1, least(coalesce(p_limit, 25), 100))
     for update skip locked
  ),
  claimed as (
    update public.team_notices n
       set email_claimed_until = now() + interval '10 minutes',
           email_tries         = n.email_tries + 1
      from picked
     where n.id = picked.id
    returning n.id, n.kind, n.payload, n.created_at, n.email_tries, n.team_id
  )
  select c.id,
         c.kind,
         c.payload,
         c.created_at,
         c.email_tries,
         c.team_id,
         t.name,
         t.account_type,
         (select coalesce(array_agg(distinct lower(u.email) order by lower(u.email)), '{}')
            from public.team_members m
            join auth.users u on u.id = m.user_id
           where m.team_id = c.team_id
             and m.role in ('owner', 'admin')
             and nullif(btrim(u.email), '') is not null
             and u.email_confirmed_at is not null),
         case when c.kind = 'pro_ending' then
           (select coalesce(jsonb_agg(jsonb_build_object(
                     'client',     cl.name,
                     'address',    l.address,
                     'suburb',     l.suburb,
                     'workflow',   coalesce(w.label, v.kind),
                     'started_at', v.started_at) order by v.started_at), '[]'::jsonb)
              from public.visits v
              join public.locations l on l.id = v.location_id
              join public.clients cl  on cl.id = l.client_id
              left join public.workflows w on w.id = v.kind
             where v.team_id = c.team_id
               and v.completed_at is null)
         else '[]'::jsonb end
    from claimed c
    join public.teams t on t.id = c.team_id
   order by c.created_at;
$$;

-- ── finish_notice_email() ────────────────────────────────────────────────────

create or replace function public.finish_notice_email(
  p_notice_id uuid,
  p_outcome   text,
  p_error     text default null
)
returns text language plpgsql security definer set search_path = public as $$
declare
  v_status text;
begin
  if p_outcome is null or p_outcome not in ('sent', 'no_recipients', 'failed') then
    raise exception 'finish_notice_email: the outcome is sent, no_recipients or failed'
      using errcode = '22023';
  end if;

  update public.team_notices n
     set email_status = case
                          when p_outcome = 'sent'          then 'sent'
                          when p_outcome = 'no_recipients' then 'skipped'
                          when n.email_tries >= 5          then 'gave_up'
                          else 'pending'
                        end,
         emailed_at   = case when p_outcome = 'sent' then now() end,
         -- Failed: wait 15 minutes a try before the next (15, 30, 45, 60).
         email_claimed_until = case
                                 when p_outcome = 'failed' and n.email_tries < 5
                                   then now() + n.email_tries * interval '15 minutes'
                               end,
         email_error  = case when p_outcome = 'failed'
                             then left(coalesce(nullif(btrim(p_error), ''), 'no reason given'), 500) end
   where n.id = p_notice_id
     and n.email_status = 'pending'
  returning n.email_status into v_status;

  -- Unknown, or already finished (a run that overran its 10 minutes): nothing.
  return coalesce(v_status, 'unchanged');
end;
$$;

-- The function's key, and nobody else's.
revoke all     on function public.claim_notice_emails(int)              from public, anon, authenticated;
revoke all     on function public.finish_notice_email(uuid, text, text) from public, anon, authenticated;
grant  execute on function public.claim_notice_emails(int)              to service_role;
grant  execute on function public.finish_notice_email(uuid, text, text) to service_role;

notify pgrst, 'reload schema';

-- ── Every 5 minutes ──────────────────────────────────────────────────────────
--
-- pg_net makes the call from the database (Supabase's guide for calling an
-- Edge Function from Cron); pg_cron is already on from 0016. The shared
-- secret is made once, in Vault, and read at each call, so it's never written
-- in the job itself. cron.schedule() replaces a job of the same name.
--
-- A Postgres without pg_cron, pg_net or Vault (the local test database) skips
-- this and says so; the functions above are there either way.
do $$
begin
  if exists (select 1 from pg_available_extensions where name = 'pg_net') then
    create extension if not exists pg_net with schema extensions;
  end if;

  if exists (select 1 from pg_namespace where nspname = 'cron')
     and exists (select 1 from pg_namespace where nspname = 'net')
     and exists (select 1 from pg_namespace where nspname = 'vault') then
    if not exists (select 1 from vault.decrypted_secrets where name = 'notify_admins_secret') then
      perform vault.create_secret(
        replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''),
        'notify_admins_secret',
        'Sent by the pemcora-notify-admins cron job; NOTIFY_ADMINS_SECRET on the notify-admins function.');
    end if;

    perform cron.schedule('pemcora-notify-admins', '*/5 * * * *', $job$
      select net.http_post(
        url     := 'https://ygqcmlzanegqjmpbkbwc.supabase.co/functions/v1/notify-admins',
        headers := jsonb_build_object(
                     'Content-Type',    'application/json',
                     'x-notify-secret', (select decrypted_secret from vault.decrypted_secrets
                                          where name = 'notify_admins_secret')),
        body    := '{}'::jsonb,
        timeout_milliseconds := 30000)
    $job$);
  else
    raise notice 'pg_cron, pg_net or Vault isn''t available on this database: notice emails aren''t scheduled.';
  end if;
end;
$$;

-- ─────────────────────────────────────────────────────────────────────────────
-- Verification — function_can_call true, others_cannot_call true,
-- members_cannot_write true, scheduled true, secret_made true, enforced false
-- (until E6). notices_waiting is how many notices are due an email: 0 on the
-- first run, since the ones already there are skipped.
--
-- scheduled and secret_made read cron and Vault through query_to_xml, so this
-- still runs (and says false) on a database without them.
-- ─────────────────────────────────────────────────────────────────────────────

select
  has_function_privilege('service_role', 'public.claim_notice_emails(int)', 'execute')
    and has_function_privilege('service_role', 'public.finish_notice_email(uuid, text, text)', 'execute')
                                                                             as function_can_call,
  not has_function_privilege('authenticated', 'public.claim_notice_emails(int)', 'execute')
    and not has_function_privilege('anon', 'public.claim_notice_emails(int)', 'execute')
    and not has_function_privilege('authenticated', 'public.finish_notice_email(uuid, text, text)', 'execute')
    and not has_function_privilege('anon', 'public.finish_notice_email(uuid, text, text)', 'execute')
                                                                             as others_cannot_call,
  not has_column_privilege('authenticated', 'public.team_notices', 'email_status', 'update')
    and not has_column_privilege('authenticated', 'public.team_notices', 'emailed_at', 'update')
                                                                             as members_cannot_write,
  case when to_regclass('cron.job') is null then false
       else (xpath('/row/n/text()', query_to_xml(
              $q$select count(*) as n from cron.job
                  where active and jobname = 'pemcora-notify-admins' and schedule = '*/5 * * * *'$q$,
              false, true, '')))[1]::text = '1'
  end                                                                        as scheduled,
  case when to_regclass('vault.decrypted_secrets') is null then false
       else (xpath('/row/n/text()', query_to_xml(
              $q$select count(*) as n from vault.decrypted_secrets
                  where name = 'notify_admins_secret' and length(decrypted_secret) >= 32$q$,
              false, true, '')))[1]::text = '1'
  end                                                                        as secret_made,
  (select count(*) from public.team_notices where email_status = 'pending') as notices_waiting,
  (select enforce_limits from public.app_settings)                          as enforced;
