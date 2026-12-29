-- ─────────────────────────────────────────────────────────────────────────────
-- 0021 — one Free team per person per trade (D11), and Custom List on Pro (E6g)
-- ─────────────────────────────────────────────────────────────────────────────
--
-- Build plan E6g, from the pre-E6 security review (M.D.'s notes in 2.3 and 2.1,
-- 11 November).
--
-- One Free team per person per trade. Limits are per team, so one person could
-- make a team for every extra inspection they wanted. The trades are AV and
-- electrical (packs.trade): a person may own one Free AV team and one Free
-- electrical team. Landlord and agency accounts hold no pack, so no trade, and
-- aren't counted (D15). One person with several email addresses counts as
-- several people.
--
--   Making a second Free team in a trade the person already owns one in is
--   refused (PT402, hint one_free_team), with the app offering Pro for it. So
--   is swapping a Free team's starter pack into such a trade.
--   create_organisation_for_pro() makes it anyway, for someone who's about to
--   pay: until it's Pro it has no free inspection.
--
--   The free inspection is the guard. A Free team whose owner owns another Free
--   team in the same trade that has been theirs and Free for longer gets none
--   (team_visit_limit() is 0): it stays readable and its open visits can be
--   finished, but it starts nothing new until it upgrades. That covers a team
--   dropping to Free (cancelled, a declined card past its 7 days, a pause past
--   its date) and one handed over to someone who already owns one (D14): the
--   order is by the later of when the team became Free (subscriptions.free_since,
--   or when Pro ended by the clock) and when its owner became its owner
--   (team_members.owner_since).
--
--   Counted on the person too (E6j, from the E6i re-check's R1 and R2). The
--   monthly count is per team, so deleting a Free team and making a new one,
--   or handing a team whose inspection was used to someone else, used to bring
--   a fresh inspection the same month. Each inspection a team not on Pro
--   starts is also counted on its owner, per trade per month
--   (owner_usage, which isn't deleted with a team), and refused past the
--   team's own allowance on either count. The team that was Free first still
--   decides which team may use it.
--
--   Every pack but core must have a trade (E6j, S1), so a state pack added
--   later can't fall outside this by mistake.
--
-- Custom List on Pro. The core pack's Custom List needs Pro once limits are on:
-- a new custom visit on Free is refused (PT402, hint upgrade). Custom visits
-- already there stay readable, and an open one can still be finished (2.2).
--
-- Replaces 0006's team_visit_limit(), count_inspection() and
-- choose_starter_pack(), 0015's gate_visit_pack(), 0018's 4-argument
-- create_organisation() and 0020's team_entitlements(). Re-running any of those
-- files puts its own version back: run this one again after.
--
-- Safe to re-run. Applied by M.D. in the Supabase SQL editor, after 0020.

-- ── Trades ───────────────────────────────────────────────────────────────────
alter table public.packs add column if not exists trade text;
update public.packs set trade = 'av'         where id = 'av' and trade is distinct from 'av';
update public.packs set trade = 'electrical' where id in ('vic_rental', 'qld_electrical', 'electrical_general')
                                              and trade is distinct from 'electrical';

-- Every pack but core has one (E6j, from the E6i re-check's S1). A team's
-- trade is its starter pack's, so a state pack added later (G2) without one
-- would be outside this rule altogether: adding it that way is refused, so
-- add it with its trade in the same insert. A trigger after the row is
-- written, not a check constraint: 0006's re-run upserts its packs without a
-- trade, and a constraint is tested on that proposed row before the conflict
-- turns it into an update that keeps the trade.
alter table public.packs drop constraint if exists packs_trade_set;

create or replace function public.keep_pack_trade()
returns trigger language plpgsql set search_path = public as $$
begin
  if new.id <> 'core' and new.trade is null then
    raise exception 'The pack "%" needs a trade (av, electrical): a team''s trade is its starter pack''s, and one Free team per trade counts by it', new.id
      using errcode = 'check_violation';
  end if;
  return null;
end;
$$;

drop trigger if exists packs_keep_trade on public.packs;
create trigger packs_keep_trade after insert or update on public.packs
  for each row execute function public.keep_pack_trade();

-- ── Since when ───────────────────────────────────────────────────────────────
--
-- free_since: when the plan row last became Free (a new team starts Free).
-- owner_since: when the owner became the owner (made the team, or was handed it).
alter table public.subscriptions add column if not exists free_since timestamptz;
alter table public.team_members  add column if not exists owner_since timestamptz;

update public.subscriptions s set free_since = t.created_at
  from public.teams t
 where t.id = s.team_id and s.plan = 'free' and s.free_since is null;
update public.team_members set owner_since = created_at where role = 'owner' and owner_since is null;

create or replace function public.keep_free_since()
returns trigger language plpgsql set search_path = public as $$
begin
  if new.plan <> 'free' then
    new.free_since := null;
  elsif tg_op = 'INSERT' then
    new.free_since := coalesce(new.free_since, now());
  elsif old.plan <> 'free' or new.free_since is null then
    -- Nested, not `tg_op = 'UPDATE' and old.plan ...` — see 0005.
    new.free_since := now();
  end if;
  return new;
end;
$$;

drop trigger if exists subscriptions_keep_free_since on public.subscriptions;
create trigger subscriptions_keep_free_since before insert or update on public.subscriptions
  for each row execute function public.keep_free_since();

create or replace function public.keep_owner_since()
returns trigger language plpgsql set search_path = public as $$
begin
  if new.role <> 'owner' then
    new.owner_since := null;
  elsif tg_op = 'INSERT' then
    new.owner_since := now();
  elsif old.role <> 'owner' or new.team_id <> old.team_id then
    new.owner_since := now();
  end if;
  return new;
end;
$$;

drop trigger if exists team_members_keep_owner_since on public.team_members;
create trigger team_members_keep_owner_since before insert or update of role, team_id on public.team_members
  for each row execute function public.keep_owner_since();

/** The team's trade: its starter pack's. None for a landlord, or a team without a starter. */
create or replace function public.team_trade(_team_id uuid)
returns text language sql security definer stable set search_path = public as $$
  select p.trade
    from public.team_packs tp
    join public.packs p on p.id = tp.pack_id
    join public.teams t on t.id = tp.team_id
   where tp.team_id = _team_id and tp.source = 'starter' and t.account_type = 'provider';
$$;

/**
 * Since when this team has been Free and its owner's: null while it's Pro. Pro
 * ended by the clock (cancel_at, day 7 of a declined card, a pause's end) has no
 * change to the plan row, so that end is taken from the row itself.
 */
create or replace function public.free_and_owned_since(_team_id uuid)
returns timestamptz language sql security definer stable set search_path = public as $$
  select case when public.team_is_pro(_team_id) then null else greatest(
           coalesce(
             s.free_since,
             least(case when s.cancel_at <= now() then s.cancel_at end,
                   case when s.past_due_since + interval '7 days' <= now() then s.past_due_since + interval '7 days' end,
                   case when s.paused_until <= now() then s.paused_until end),
             now()),
           coalesce((select m.owner_since from public.team_members m
                      where m.team_id = _team_id and m.role = 'owner'), '-infinity'::timestamptz))
         end
    from public.subscriptions s
   where s.team_id = _team_id;
$$;

/**
 * A Free team whose owner owns another Free team in the same trade that has been
 * theirs and Free for longer (D11, D14). Ties go by team id, so exactly one of
 * them keeps the free inspection.
 */
create or replace function public.free_elsewhere(_team_id uuid)
returns boolean language sql security definer stable set search_path = public as $$
  with me as (
    select m.user_id as owner, public.team_trade(_team_id) as trade,
           public.free_and_owned_since(_team_id) as since
      from public.team_members m
     where m.team_id = _team_id and m.role = 'owner'
  )
  select coalesce((
    select me.trade is not null and me.since is not null and exists (
      select 1
        from public.team_members o
       where o.user_id = me.owner and o.role = 'owner' and o.team_id <> _team_id
         and public.team_trade(o.team_id) = me.trade
         and public.free_and_owned_since(o.team_id) is not null
         and (public.free_and_owned_since(o.team_id), o.team_id) < (me.since, _team_id))
      from me
  ), false);
$$;

/** Whether this person may make (or swap into) a Free team in this trade: no other Free team of theirs in it. */
create or replace function public.owns_free_team_in(_user_id uuid, _trade text, _except uuid default null)
returns boolean language sql security definer stable set search_path = public as $$
  select _trade is not null and exists (
    select 1 from public.team_members o
     where o.user_id = _user_id and o.role = 'owner'
       and o.team_id is distinct from _except
       and public.team_trade(o.team_id) = _trade
       and not public.team_is_pro(o.team_id));
$$;

-- ── The free inspection ──────────────────────────────────────────────────────

-- Inspections each person's Free teams started, per trade per month (E6j).
-- Keyed on the owner when the visit was counted, and kept when a team is
-- deleted or handed over. Only the functions below read or write it.
create table if not exists public.owner_usage (
  user_id        uuid not null references auth.users(id) on delete cascade,
  trade          text not null,
  period         date not null,   -- first day of the month, Sydney time
  visits_started int  not null default 0,
  primary key (user_id, trade, period)
);
alter table public.owner_usage enable row level security;
revoke all on table public.owner_usage from public, anon, authenticated, service_role;

-- 0006's: none for a second Free team in a trade.
create or replace function public.team_visit_limit(_team_id uuid)
returns int language sql security definer stable set search_path = public as $$
  select case
    when public.team_is_pro(_team_id) then null
    when public.free_elsewhere(_team_id) then 0
    when not exists (select 1 from public.subscriptions s where s.team_id = _team_id) then 1
    else (select s.monthly_visit_limit from public.subscriptions s where s.team_id = _team_id)
  end;
$$;

-- 0006's, saying why when it's that, and counting on the owner too (E6j).
create or replace function public.count_inspection(_team_id uuid)
returns void language plpgsql security definer set search_path = public as $$
declare
  v_limit  int;
  v_used   int;
  v_mine   int;
  v_owner  uuid;
  v_trade  text;
  v_period date := date_trunc('month', public.local_day(now()))::date;
begin
  -- Counted with the switch off too, so there is real usage to price against.
  insert into public.team_usage as u (team_id, period, visits_started)
    values (_team_id, v_period, 1)
    on conflict (team_id, period) do update set visits_started = u.visits_started + 1
    returning u.visits_started into v_used;

  v_limit := public.team_visit_limit(_team_id);

  -- Not on Pro: the owner's free inspections in this trade this month, across
  -- every team they own or owned (R1, R2). Locked after the team's count, so
  -- two of one person's teams starting at once queue here.
  if v_limit is not null then
    select m.user_id into v_owner from public.team_members m where m.team_id = _team_id and m.role = 'owner';
    v_trade := public.team_trade(_team_id);
    if v_owner is not null and v_trade is not null then
      insert into public.owner_usage as o (user_id, trade, period, visits_started)
        values (v_owner, v_trade, v_period, 1)
        on conflict (user_id, trade, period) do update set visits_started = o.visits_started + 1
        returning o.visits_started into v_mine;
    end if;
  end if;

  if public.limits_enforced() and v_limit is not null and greatest(v_used, coalesce(v_mine, 0)) > v_limit then
    if v_limit = 0 and public.free_elsewhere(_team_id) then
      raise exception 'Another Free team you own does this kind of work, and it has the free inspection. Upgrade this team to Pro to start visits here.'
        using errcode = 'PT402', hint = 'upgrade';
    end if;
    if v_used <= v_limit then
      raise exception 'This month''s free inspection for this kind of work has been used in another team of this team''s owner. Upgrade this team to Pro to start visits here.'
        using errcode = 'PT402', hint = 'upgrade';
    end if;
    raise exception 'This plan includes % inspection% a month, and this month''s % been used',
      v_limit,
      case when v_limit = 1 then '' else 's' end,
      case when v_limit = 1 then 'has' else 'have' end
      using errcode = 'PT402', hint = 'upgrade';
  end if;
end;
$$;

-- ── Making a team, and swapping its pack ─────────────────────────────────────

/** The refusal, in words: which trade. */
create or replace function public._one_free_team(_trade text)
returns void language plpgsql set search_path = public as $$
begin
  raise exception 'You already have a Free % team. Each person has one Free team per kind of work: upgrade that one, or make this one on Pro.',
    case _trade when 'av' then 'AV' else _trade end
    using errcode = 'PT402', hint = 'one_free_team';
end;
$$;

-- 0018's, refusing a second Free team in a trade. Set pemcora.for_pro (only
-- create_organisation_for_pro() below does) and it's made anyway.
create or replace function public.create_organisation(
  p_name         text,
  p_account_type text default 'provider',
  p_pack_id      text default null,
  p_description  text default ''
)
returns public.teams language plpgsql security definer set search_path = public as $$
declare
  v_uid  uuid := auth.uid();
  v_team public.teams;
begin
  if v_uid is null then raise exception 'Not authenticated'; end if;
  if coalesce(p_account_type, '') not in ('provider', 'landlord', 'agency') then
    raise exception 'An organisation is a provider, a landlord or an agency, not "%"', p_account_type;
  end if;
  if p_account_type = 'provider' and nullif(btrim(coalesce(p_pack_id, '')), '') is null then
    raise exception 'Choose the pack this team starts with';
  end if;

  if p_account_type = 'provider' and public.limits_enforced()
     and coalesce(current_setting('pemcora.for_pro', true), '') <> 'on'
     and public.owns_free_team_in(v_uid, (select p.trade from public.packs p where p.id = p_pack_id)) then
    perform public._one_free_team((select p.trade from public.packs p where p.id = p_pack_id));
  end if;

  insert into public.teams (name, description, invite_code, account_type)
    values (coalesce(nullif(trim(p_name), ''), 'My Team'), coalesce(trim(p_description), ''),
            public.new_join_code(), p_account_type)
    returning * into v_team;

  -- The creator is the owner, not merely an admin.
  insert into public.team_members (team_id, user_id, role) values (v_team.id, v_uid, 'owner');
  insert into public.member_prefs  (team_id, user_id)       values (v_team.id, v_uid);
  insert into public.team_settings (team_id)                values (v_team.id);
  insert into public.team_templates (team_id, kind)
    values (v_team.id, 'maintenance'), (v_team.id, 'commissioning'), (v_team.id, 'custom');

  if p_account_type = 'provider' then
    perform public.choose_starter_pack(v_team.id, p_pack_id);
  end if;

  return v_team;
end;
$$;

/**
 * The same as the sign-up screen's create_organisation() (0008's six arguments),
 * for a team that's going straight to Checkout: made even when its owner already
 * has a Free team in that trade. Until it's Pro it has no free inspection, so
 * nothing is gained by making it any other way.
 */
create or replace function public.create_organisation_for_pro(
  p_name         text,
  p_account_type text,
  p_pack_id      text,
  p_description  text,
  p_state        text,
  p_addons       text[]
)
returns public.teams language plpgsql security definer set search_path = public as $$
begin
  perform set_config('pemcora.for_pro', 'on', true);
  return public.create_organisation(p_name, p_account_type, p_pack_id, p_description, p_state, p_addons);
end;
$$;

-- 0006's, refusing a Free team's swap into a trade its owner already has a Free team in.
create or replace function public.choose_starter_pack(p_team_id uuid, p_pack_id text)
returns void language plpgsql security definer set search_path = public as $$
declare
  v_old       text;
  v_old_trade text;
  v_new_trade text;
begin
  if not public.is_team_admin(p_team_id) then
    raise exception 'Only an owner or admin can choose this team''s pack';
  end if;
  if p_pack_id = 'core' or not exists (select 1 from public.packs where id = p_pack_id) then
    raise exception 'There is no pack called "%"', p_pack_id;
  end if;
  if (select account_type from public.teams where id = p_team_id) <> 'provider' then
    raise exception 'Packs are for teams that carry out inspections';
  end if;

  -- Locked before the visits are looked at; see gate_visit_pack().
  select pack_id into v_old
    from public.team_packs
   where team_id = p_team_id and source = 'starter'
     for update;

  if v_old = p_pack_id then return; end if;

  if exists (select 1 from public.team_packs where team_id = p_team_id and pack_id = p_pack_id) then
    raise exception 'This team already has the % pack', (select label from public.packs where id = p_pack_id);
  end if;

  if v_old is not null then
    if public.pack_in_use(p_team_id, v_old) then
      raise exception 'This team already has work under its current pack, so it cannot be swapped. Add the other pack instead.'
        using errcode = 'PT402', hint = 'upgrade';
    end if;

    -- A swap into another trade (D11): not for a Free team whose owner has a
    -- Free team in that trade already.
    select trade into v_old_trade from public.packs where id = v_old;
    select trade into v_new_trade from public.packs where id = p_pack_id;
    if public.limits_enforced() and v_new_trade is distinct from v_old_trade
       and not public.team_is_pro(p_team_id)
       and public.owns_free_team_in(
             (select m.user_id from public.team_members m where m.team_id = p_team_id and m.role = 'owner'),
             v_new_trade, p_team_id) then
      perform public._one_free_team(v_new_trade);
    end if;

    delete from public.team_packs
     where team_id = p_team_id and pack_id = v_old and source = 'starter';
  end if;

  insert into public.team_packs (team_id, pack_id, source)
    values (p_team_id, p_pack_id, 'starter');

  -- Empty rows, exactly as create_team leaves its three: the app seeds each one
  -- from src/data/ on first read, and only an admin's write persists it.
  insert into public.team_templates (team_id, kind)
    select p_team_id, w.id from public.workflows w where w.pack_id = p_pack_id
    on conflict (team_id, kind) do nothing;
end;
$$;

-- ── Custom List on Pro ───────────────────────────────────────────────────────

-- 0015's gate, with the Custom List (core) for Pro once limits are on.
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

  if v_pack = 'core' then
    if public.limits_enforced() and not public.team_is_pro(new.team_id) then
      raise exception 'Custom lists come with Pro'
        using errcode = 'PT402', hint = 'upgrade';
    end if;
  else
    -- Read under a share lock on the pack row this visit relies on.
    -- choose_starter_pack() locks the same row before it looks for visits, and
    -- the webhook's delete of an add-on waits for it too, so neither can pass a
    -- visit that is being saved under the pack it is taking away.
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

-- ── What the app reads about the plan ────────────────────────────────────────
--
-- 0020's team_entitlements() with free_elsewhere: no free inspection here
-- because another Free team of the owner's has it (D11), for the usage line.
-- Not on Pro, visits_used is the larger of the team's count and its owner's
-- in its trade (E6j), so "1 of 1 used" and the Start button agree with what
-- count_inspection() will refuse.
create or replace function public.team_entitlements(p_team_id uuid)
returns jsonb language sql security definer stable set search_path = public as $$
  select case when not public.is_team_member(p_team_id) then null else jsonb_build_object(
    'enforced',     public.limits_enforced(),
    'account_type', (select t.account_type from public.teams t where t.id = p_team_id),
    'plan',         coalesce((select s.plan from public.subscriptions s where s.team_id = p_team_id), 'free'),
    'is_pro',       public.team_is_pro(p_team_id),
    'seat_limit',   public.team_seat_limit(p_team_id),
    'seats_used',   (select count(*) from public.team_members m where m.team_id = p_team_id),
    'seats_held',   (select count(*) from public.team_members m where m.team_id = p_team_id and m.has_seat),
    'has_seat',     coalesce((select m.has_seat from public.team_members m
                               where m.team_id = p_team_id and m.user_id = auth.uid()), false),
    'worker',       public.is_team_worker(p_team_id),
    'visit_limit',  public.team_visit_limit(p_team_id),
    'free_elsewhere', public.free_elsewhere(p_team_id),
    'visits_used',  greatest(
                      coalesce((
                        select u.visits_started from public.team_usage u
                         where u.team_id = p_team_id
                           and u.period = date_trunc('month', public.local_day(now()))::date
                      ), 0),
                      case when public.team_is_pro(p_team_id) then 0 else coalesce((
                        select o.visits_started
                          from public.owner_usage o
                          join public.team_members m on m.user_id = o.user_id
                         where m.team_id = p_team_id and m.role = 'owner'
                           and o.trade = public.team_trade(p_team_id)
                           and o.period = date_trunc('month', public.local_day(now()))::date
                      ), 0) end),
    'packs',        '["core"]'::jsonb || coalesce((
                      select jsonb_agg(p.pack_id order by p.pack_id)
                        from public.team_packs p where p.team_id = p_team_id
                    ), '[]'::jsonb),
    'past_due_until', (select s.past_due_since + interval '7 days' from public.subscriptions s
                        where s.team_id = p_team_id and s.status = 'past_due'),
    'cancel_at',      (select s.cancel_at from public.subscriptions s where s.team_id = p_team_id),
    'paused_until',   (select s.paused_until from public.subscriptions s where s.team_id = p_team_id),
    'import_used',    (select t.import_used_at is not null from public.teams t where t.id = p_team_id),
    'open_visits',    (select count(*) from public.visits v
                        where v.team_id = p_team_id and v.completed_at is null),
    'starter_pack',   (select p.pack_id from public.team_packs p
                        where p.team_id = p_team_id and p.source = 'starter'),
    'starter_in_use', coalesce((select public.pack_in_use(p.team_id, p.pack_id) from public.team_packs p
                                 where p.team_id = p_team_id and p.source = 'starter'), false)
  ) end;
$$;

-- ── Who may call what ────────────────────────────────────────────────────────
revoke execute on function public.create_organisation(text, text, text, text)                      from public, anon;
grant  execute on function public.create_organisation(text, text, text, text)                      to authenticated;
revoke execute on function public.create_organisation_for_pro(text, text, text, text, text, text[]) from public, anon;
grant  execute on function public.create_organisation_for_pro(text, text, text, text, text, text[]) to authenticated;
revoke execute on function public.choose_starter_pack(uuid, text)                                  from public, anon;
grant  execute on function public.choose_starter_pack(uuid, text)                                  to authenticated;
revoke execute on function public.team_entitlements(uuid)                                          from public, anon;
grant  execute on function public.team_entitlements(uuid)                                          to authenticated;

revoke execute on function public.team_visit_limit(uuid)        from public, anon, authenticated;
revoke execute on function public.count_inspection(uuid)        from public, anon, authenticated;
revoke execute on function public.gate_visit_pack()             from public, anon, authenticated;
revoke execute on function public.team_trade(uuid)              from public, anon, authenticated, service_role;
revoke execute on function public.free_and_owned_since(uuid)    from public, anon, authenticated, service_role;
revoke execute on function public.free_elsewhere(uuid)          from public, anon, authenticated, service_role;
revoke execute on function public.owns_free_team_in(uuid, text, uuid) from public, anon, authenticated, service_role;
revoke execute on function public._one_free_team(text)          from public, anon, authenticated, service_role;
revoke execute on function public.keep_free_since()             from public, anon, authenticated, service_role;
revoke execute on function public.keep_owner_since()            from public, anon, authenticated, service_role;
revoke execute on function public.keep_pack_trade()             from public, anon, authenticated, service_role;

notify pgrst, 'reload schema';

-- ─────────────────────────────────────────────────────────────────────────────
-- Verification — trades_set true, free_since_kept true, owner_since_kept true,
-- second_free_team_has_none true, counted_per_person true, custom_list_on_pro
-- true, enforced false (until the end of E6).
-- ─────────────────────────────────────────────────────────────────────────────

select
  not exists (select 1 from public.packs where id <> 'core' and trade is null)
    and (select trade from public.packs where id = 'core') is null
    and exists (select 1 from pg_trigger where tgname = 'packs_keep_trade' and not tgisinternal)
                                                                                 as trades_set,
  not exists (select 1 from public.subscriptions where plan = 'free' and free_since is null)
    and exists (select 1 from pg_trigger where tgname = 'subscriptions_keep_free_since' and not tgisinternal)
                                                                                 as free_since_kept,
  not exists (select 1 from public.team_members where role = 'owner' and owner_since is null)
    and exists (select 1 from pg_trigger where tgname = 'team_members_keep_owner_since' and not tgisinternal)
                                                                                 as owner_since_kept,
  pg_get_functiondef('public.team_visit_limit(uuid)'::regprocedure) like '%free_elsewhere%'
                                                                                 as second_free_team_has_none,
  pg_get_functiondef('public.count_inspection(uuid)'::regprocedure) like '%owner_usage%'
    and not has_table_privilege('authenticated', 'public.owner_usage', 'select')
                                                                                 as counted_per_person,
  pg_get_functiondef('public.gate_visit_pack()'::regprocedure) like '%Custom lists come with Pro%'
                                                                                 as custom_list_on_pro,
  (select enforce_limits from public.app_settings)                              as enforced;
