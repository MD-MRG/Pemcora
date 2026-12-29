-- ─────────────────────────────────────────────────────────────────────────────
-- 0020 — seats and observers (E6e)
-- ─────────────────────────────────────────────────────────────────────────────
--
-- Build plan E6e, from the pre-E6 security review's H1 (M.D.'s note in 2.7, 11
-- November). A team could pay for one seat in Stripe's portal, let people join,
-- then lower the seats and keep everyone on Pro: seats were only counted when
-- someone joined. Now each member either holds a seat or is an observer, and
-- the seat is checked on every write, not only at the door.
--
--   team_members.has_seat   a seat: does field work. Without one: an observer,
--                           who reads but changes nothing. The role (owner,
--                           admin, member) is separate: it decides who manages
--                           the team (invites, seats, billing), whether or not
--                           they hold a seat. Every member there now gets a
--                           seat, once.
--   team_members.seated_at  when the seat was given, for the order below.
--
--   is_team_worker(team)    the caller holds a seat, and once limits are on,
--                           is among the first N seat-holders (owners first,
--                           then by seated_at), N being the plan's seats. So
--                           when seats drop, the most recently seated lose
--                           field work at once, before anything else runs.
--
--   Field data (clients, sites, floors, rooms, visits, their rooms, exports,
--   equipment, checks, photos), the reports a team sends (send, resend,
--   withdraw) and the files it uploads need a seat. Two locks: restrictive
--   policies for writes made directly, and a trigger on each table, which also
--   catches the functions that write as their owner (send_report() and the
--   rest). The trigger asks only of the team's own members, so a landlord
--   opening or saving a report isn't touched by the provider's seats. Reading
--   needs only membership, as before.
--
--   Seats on Pro: a person joining a team whose seats are all taken comes in
--   as an observer, and the owners and admins get a 'joined_as_observer'
--   notice naming them. On Free it's refused, as before (2.7). Adding
--   observers is Pro only: an invitation says whether it's for a seat
--   (team_invites.seat), and an observer invitation needs Pro.
--
--   set_member_seat(team, user, seat)   the owner gives or takes a seat.
--                           Giving one is refused while the seats are full. A
--                           Free team's one seat is the owner's, and the owner
--                           may give it to another member (D13).
--
--   When the seats drop below the people holding them (Stripe's quantity
--   lowered, or Pro ending, which leaves Free's one seat), the most recently
--   seated non-owners become observers, and the owners and admins get a
--   'seats_reduced' notice. On any change to a plan row, and hourly for an end
--   that comes by the clock. is_team_worker() already holds to the order in
--   between.
--
-- Nothing changes until the limits are on, except that a member whose seat
-- the owner takes away reads only. Every member there now keeps a seat.
--
-- Changed by E6j, from the E6i re-check, while this file is still unapplied:
--
--   The 'joined_as_observer' notice is once a day per person (R3). Joining,
--   leaving and joining again with a full Pro team's code used to email every
--   owner and admin each time.
--
--   A check's reminder token isn't the team's to read (R4). It's the client's
--   credential in the reminder email's "No longer needed" link, and anyone
--   holding it can switch that check's reminders off for good without signing
--   in. An observer could read it, and so make the one write their seat
--   doesn't allow. Nothing in the app reads it; the reminder email (Phase F)
--   takes it on the server.
--
--   How often checks are due stays with the role (S2): an owner or admin
--   without a seat can change it, as they can the test lists.
--   set_workflow_interval() (0007's) marks its own writes for the seat check.
--
-- Safe to re-run. Applied by M.D. in the Supabase SQL editor, after 0019.
--
-- It replaces functions from 0005, 0006, 0007 and 0008 (the seat gates,
-- invitations, joining, the members lists, team_entitlements(),
-- set_workflow_interval()) and takes back a column 0007 grants. Re-running any
-- earlier file by itself puts its own version back: if you ever do, run every
-- file after it again too, in order, up to 0023.

-- ── Seats ────────────────────────────────────────────────────────────────────
alter table public.team_members add column if not exists has_seat  boolean not null default true;
alter table public.team_members add column if not exists seated_at timestamptz;
update public.team_members set seated_at = created_at where has_seat and seated_at is null;

alter table public.team_invites add column if not exists seat boolean not null default true;

-- 0002 already took update on team_members from signed-in callers; said again,
-- since a seat is now worth money.
revoke insert, update on table public.team_members from anon, authenticated;

/**
 * Whether the caller may do field work in a team: a member holding a seat, and
 * once limits are on, among the first N seat-holders, N the plan's seats.
 */
create or replace function public.is_team_worker(_team_id uuid)
returns boolean language plpgsql security definer stable set search_path = public as $$
declare
  v_me    public.team_members;
  v_limit int;
  v_ahead int;
begin
  select * into v_me from public.team_members where team_id = _team_id and user_id = auth.uid();
  if v_me.user_id is null or not v_me.has_seat then return false; end if;
  if not public.limits_enforced() then return true; end if;

  v_limit := public.team_seat_limit(_team_id);
  if v_limit is null then return true; end if;

  select count(*) into v_ahead
    from public.team_members m
   where m.team_id = _team_id and m.has_seat and m.user_id <> v_me.user_id
     and (case when m.role = 'owner' then 0 else 1 end, coalesce(m.seated_at, 'infinity'::timestamptz), m.user_id)
       < (case when v_me.role = 'owner' then 0 else 1 end, coalesce(v_me.seated_at, 'infinity'::timestamptz), v_me.user_id);
  return v_ahead < v_limit;
end;
$$;

/** For the app: the caller's place in a team. */
create or replace function public.my_seat(p_team_id uuid)
returns jsonb language sql security definer stable set search_path = public as $$
  select jsonb_build_object(
    'member',   public.is_team_member(p_team_id),
    'has_seat', coalesce((select m.has_seat from public.team_members m
                           where m.team_id = p_team_id and m.user_id = auth.uid()), false),
    'worker',   public.is_team_worker(p_team_id));
$$;

-- ── Field data needs a seat: the policies ────────────────────────────────────
--
-- Restrictive, so they add to each table's own policy (membership, and the
-- parent in the same team) rather than replace it. Reading isn't touched.
do $$
declare t text;
begin
  foreach t in array array[
    'clients', 'locations', 'floors', 'rooms', 'visits', 'visit_rooms', 'visit_exports',
    'assets', 'compliance_items', 'attachments'
  ] loop
    execute format('drop policy if exists %I_worker_insert on public.%I', t, t);
    execute format('create policy %I_worker_insert on public.%I as restrictive for insert to authenticated
                      with check (public.is_team_worker(team_id))', t, t);
    execute format('drop policy if exists %I_worker_update on public.%I', t, t);
    execute format('create policy %I_worker_update on public.%I as restrictive for update to authenticated
                      using (public.is_team_worker(team_id)) with check (public.is_team_worker(team_id))', t, t);
    execute format('drop policy if exists %I_worker_delete on public.%I', t, t);
    execute format('create policy %I_worker_delete on public.%I as restrictive for delete to authenticated
                      using (public.is_team_worker(team_id))', t, t);
  end loop;
end $$;

-- Files: photos, certificates and report PDFs go in the team's folder.
drop policy if exists pemcora_worker_insert on storage.objects;
create policy pemcora_worker_insert on storage.objects
  as restrictive for insert to authenticated
  with check (bucket_id not in ('evidence', 'reports') or public.is_team_worker(public.path_team(name)));

drop policy if exists pemcora_worker_delete on storage.objects;
create policy pemcora_worker_delete on storage.objects
  as restrictive for delete to authenticated
  using (bucket_id not in ('evidence', 'reports') or public.is_team_worker(public.path_team(name)));

-- ── Field data needs a seat: the triggers ────────────────────────────────────
--
-- The second lock, which also covers the functions that write as their owner.
-- Asked only of the team's own members who are signed in: a landlord, Cron,
-- the webhook, or a signed-out reader of a report link isn't one. Only for
-- the statement the person made: a row changed by another trigger, or by a
-- cascade, follows from a write that was itself checked.
create or replace function public.gate_worker_write()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  v_team uuid;
begin
  if pg_trigger_depth() > 1 or auth.uid() is null then
    return case when tg_op = 'DELETE' then old else new end;
  end if;
  v_team := (to_jsonb(case when tg_op = 'DELETE' then old else new end) ->> tg_argv[0])::uuid;
  -- How often a check is due is a setting, which stays with the role (2.7):
  -- set_workflow_interval(), owners and admins only, marks its own writes to
  -- the team's checks for as long as it runs (E6j, S2). Nothing else sets it.
  if tg_table_name = 'compliance_items' and tg_op <> 'DELETE'
     and coalesce(current_setting('pemcora.interval_write', true), '') = 'on'
     and public.is_team_admin(v_team) then
    return new;
  end if;
  if v_team is not null and public.is_team_member(v_team) and not public.is_team_worker(v_team) then
    raise exception 'You''re an observer in this team: you can see its work but not change it. Ask the owner for a seat.'
      using errcode = 'PT403', hint = 'observer';
  end if;
  return case when tg_op = 'DELETE' then old else new end;
end;
$$;

do $$
declare t text;
begin
  foreach t in array array[
    'clients', 'locations', 'floors', 'rooms', 'visits', 'visit_rooms', 'visit_exports',
    'assets', 'compliance_items', 'attachments'
  ] loop
    execute format('drop trigger if exists %I_gate_worker on public.%I', t, t);
    execute format('create trigger %I_gate_worker before insert or update or delete on public.%I
                      for each row execute function public.gate_worker_write(''team_id'')', t, t);
  end loop;
end $$;

-- Sending, resending (a new token and expiry) and withdrawing a report: the
-- sending team's seat. Not the other updates: opening a report link stamps
-- opened_at, and saving it fills in the recipient, which anyone who reads it
-- may do.
drop trigger if exists report_deliveries_gate_worker on public.report_deliveries;
create trigger report_deliveries_gate_worker
  before insert or delete or update of token, link_expires_at on public.report_deliveries
  for each row execute function public.gate_worker_write('provider_team_id');

-- A landlord removing a provider's link: the landlord team's seat.
drop trigger if exists site_links_gate_worker on public.site_links;
create trigger site_links_gate_worker before insert or delete on public.site_links
  for each row execute function public.gate_worker_write('recipient_team_id');

-- ── A check's reminder token isn't the team's to read (E6j, R4) ──────────────
--
-- 0007 lets members read every column of compliance_items. The reminder token
-- is the credential behind the email's "No longer needed" link, which works
-- without signing in, so an observer reading it could switch a client's
-- reminders off for good. Every other column stays readable, as before. A
-- column added to compliance_items later needs its own select grant.
do $$
declare v_cols text;
begin
  select string_agg(quote_ident(c.column_name), ', ' order by c.ordinal_position) into v_cols
    from information_schema.columns c
   where c.table_schema = 'public' and c.table_name = 'compliance_items'
     and c.column_name <> 'reminder_token';
  revoke select on table public.compliance_items from authenticated;
  revoke select (reminder_token) on table public.compliance_items from authenticated;
  execute format('grant select (%s) on table public.compliance_items to authenticated', v_cols);
end $$;

-- ── How often checks are due: a setting, with the role (E6j, S2) ─────────────
--
-- 0007's set_workflow_interval(), owners and admins only, with one change: it
-- marks its own writes to the team's checks, for as long as it runs, so the
-- seat check lets an owner or admin without a seat change the interval (an
-- owner who gave the Free team's one seat to their technician, say).
-- Anything else they write to a check still needs a seat.
create or replace function public.set_workflow_interval(
  p_team_id     uuid,
  p_workflow_id text,
  p_client_id   uuid,
  p_months      int
)
returns void language plpgsql security definer set search_path = public as $$
declare
  v_label      text;
  v_fixed      boolean;
  v_loc        record;
  v_interval   int;
  v_last_day   date;
  v_last_visit uuid;
begin
  if not public.is_team_admin(p_team_id) then
    raise exception 'Only an owner or admin can set how often a check is done';
  end if;

  select w.label, w.interval_fixed into v_label, v_fixed
    from public.workflows w where w.id = p_workflow_id;
  if v_label is null then
    raise exception 'There is no workflow called "%"', p_workflow_id;
  end if;
  if v_fixed then
    raise exception 'How often the % is done is set by law, so it cannot be changed', lower(v_label);
  end if;
  if p_client_id is not null
     and not exists (select 1 from public.clients c where c.id = p_client_id and c.team_id = p_team_id) then
    raise exception 'That client is not in this team';
  end if;
  if p_months is not null and p_months not between 1 and 120 then
    raise exception 'An interval is between 1 and 120 months';
  end if;

  -- The mark gate_worker_write() honours, for this function's own writes only.
  perform set_config('pemcora.interval_write', 'on', true);

  if p_months is null then
    delete from public.workflow_intervals
     where team_id = p_team_id and workflow_id = p_workflow_id
       and client_id is not distinct from p_client_id;
  elsif p_client_id is null then
    insert into public.workflow_intervals (team_id, workflow_id, client_id, interval_months)
      values (p_team_id, p_workflow_id, null, p_months)
      on conflict (team_id, workflow_id) where client_id is null
      do update set interval_months = excluded.interval_months;
  else
    insert into public.workflow_intervals (team_id, workflow_id, client_id, interval_months)
      values (p_team_id, p_workflow_id, p_client_id, p_months)
      on conflict (team_id, workflow_id, client_id) where client_id is not null
      do update set interval_months = excluded.interval_months;
  end if;

  for v_loc in
    select l.id from public.locations l
     where l.team_id = p_team_id and (p_client_id is null or l.client_id = p_client_id)
  loop
    v_interval := public.effective_interval(p_team_id, p_workflow_id, v_loc.id);

    if v_interval is null then
      update public.compliance_items
         set active = false
       where location_id = v_loc.id and obligation = p_workflow_id and active;
      continue;
    end if;

    select v.id, public.local_day(v.completed_at) into v_last_visit, v_last_day
      from public.visits v
     where v.location_id = v_loc.id and v.team_id = p_team_id
       and v.kind = p_workflow_id and v.completed_at is not null
     order by v.completed_at desc
     limit 1;

    insert into public.compliance_items
      (team_id, location_id, obligation, label, satisfied_by, interval_months)
    values (p_team_id, v_loc.id, p_workflow_id, v_label, p_workflow_id, v_interval)
    on conflict (location_id, obligation) do nothing;

    -- greatest() skips NULLs: a later date already on the item (entered by
    -- hand, say) is kept rather than pulled back to the last visit.
    update public.compliance_items c
       set interval_months  = v_interval,
           satisfied_by     = p_workflow_id,
           active           = true,
           last_done_on     = greatest(c.last_done_on, v_last_day),
           last_visit_id    = case when v_last_day is not null
                                    and (c.last_done_on is null or v_last_day >= c.last_done_on)
                                   then v_last_visit else c.last_visit_id end,
           next_due_on      = (greatest(c.last_done_on, v_last_day)
                               + make_interval(months => v_interval))::date,
           last_reminded_at = case when (greatest(c.last_done_on, v_last_day)
                                         + make_interval(months => v_interval))::date
                                        is distinct from c.next_due_on
                                   then null else c.last_reminded_at end
     where c.location_id = v_loc.id and c.obligation = p_workflow_id;
  end loop;

  -- Off again, so nothing later in the same transaction is let through.
  perform set_config('pemcora.interval_write', '', true);
end;
$$;

-- ── Joining: a seat, or on Pro an observer ───────────────────────────────────
--
-- 0006's gate, counting seat-holders. Also keeps seated_at, and refuses a seat
-- given beyond the plan's seats however it's written.
create or replace function public.gate_team_seats()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  v_limit  int;
  v_used   int;
  v_moved  boolean := tg_op = 'INSERT';
  v_given  boolean := false;
  v_email  text;
  v_name   text;
begin
  -- Nested, not `tg_op = 'UPDATE' and old.team_id ...` — see 0005.
  if tg_op = 'UPDATE' then
    v_moved := new.team_id <> old.team_id;
    v_given := not v_moved and new.has_seat and not old.has_seat;
    -- Moved to another team (move_member()): they arrive as a member whatever
    -- they were, and go for a seat there as anyone joining does.
    if v_moved then new.has_seat := true; end if;
  end if;

  if not new.has_seat then
    new.seated_at := null;
  elsif v_moved or v_given then
    new.seated_at := now();
  end if;

  if not (v_moved or v_given) then return new; end if;
  if not public.limits_enforced() then return new; end if;

  perform 1 from public.subscriptions where team_id = new.team_id for update;

  if not new.has_seat then
    if not public.team_is_pro(new.team_id) then
      raise exception 'Observers come with Pro'
        using errcode = 'PT402', hint = 'upgrade';
    end if;
    return new;
  end if;

  v_limit := public.team_seat_limit(new.team_id);
  if v_limit is null then return new; end if;

  select count(*) into v_used
    from public.team_members
   where team_id = new.team_id and has_seat and user_id <> new.user_id;
  if v_used < v_limit then return new; end if;

  -- Full. Giving a seat away: refused. Joining a Pro team: as an observer, and
  -- the owners and admins are told who (2.7). Joining a Free team: refused.
  if not v_given and public.team_is_pro(new.team_id) then
    new.has_seat := false;
    new.seated_at := null;
    select lower(u.email) into v_email from auth.users u where u.id = new.user_id;
    select i.invitee_name into v_name
      from public.team_invites i
     where i.team_id = new.team_id and lower(i.email) = v_email
     order by i.created_at desc limit 1;
    -- Once a day per person (E6j, R3): leaving and joining again with the code
    -- doesn't email the owners and admins again.
    insert into public.team_notices (team_id, kind, payload, once_key)
      values (new.team_id, 'joined_as_observer', jsonb_build_object(
        'user_id', new.user_id, 'email', coalesce(v_email, ''), 'name', coalesce(v_name, ''), 'seats', v_limit),
        'joined_as_observer:' || new.user_id || ':' || public.local_day(now()))
      on conflict (team_id, once_key) where once_key is not null do nothing;
    return new;
  end if;

  raise exception 'This team''s plan has % seat%, and every one is taken',
    v_limit, case when v_limit = 1 then '' else 's' end
    using errcode = 'PT402', hint = 'upgrade';
end;
$$;

drop trigger if exists team_members_gate_seats on public.team_members;
create trigger team_members_gate_seats before insert or update of team_id, has_seat on public.team_members
  for each row execute function public.gate_team_seats();

-- 0006's invitation gate: a seat invitation counts against the seats; an
-- observer invitation needs Pro.
create or replace function public.gate_team_invites()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  v_limit int;
  v_used  int;
begin
  if not public.limits_enforced() then return new; end if;
  perform 1 from public.subscriptions where team_id = new.team_id for update;

  if not new.seat then
    if not public.team_is_pro(new.team_id) then
      raise exception 'Observers come with Pro' using errcode = 'PT402', hint = 'upgrade';
    end if;
    return new;
  end if;

  v_limit := public.team_seat_limit(new.team_id);
  if v_limit is null then return new; end if;

  select (select count(*) from public.team_members m where m.team_id = new.team_id and m.has_seat)
       + (select count(*) from public.team_invites i
           where i.team_id = new.team_id and i.seat and i.accepted_at is null
             and i.cancelled_at is null and i.expires_at > now())
    into v_used;

  if v_used >= v_limit then
    raise exception 'Every seat on this team''s plan is taken or already invited (% of %)', v_used, v_limit
      using errcode = 'PT402', hint = 'upgrade';
  end if;
  return new;
end;
$$;

/**
 * 0006's seat check every road in shares. On Pro there's always room: as an
 * observer once the seats are taken (gate_team_seats() makes them one). On
 * Free, full, the invitation is cancelled and the admins told, as before; so
 * is an observer invitation on a team that has dropped to Free.
 */
create or replace function public.claim_seat(_team_id uuid, _invite_id uuid default null)
returns boolean language plpgsql security definer set search_path = public as $$
declare
  v_limit  int;
  v_used   int;
  v_seat   boolean := true;
  v_invite public.team_invites;
begin
  if not public.limits_enforced() then return true; end if;

  perform 1 from public.subscriptions where team_id = _team_id for update;

  if public.team_is_pro(_team_id) then return true; end if;

  if _invite_id is not null then
    select coalesce(i.seat, true) into v_seat from public.team_invites i where i.id = _invite_id;
    v_seat := coalesce(v_seat, true);
  end if;

  if v_seat then
    v_limit := public.team_seat_limit(_team_id);
    if v_limit is null then return true; end if;
    select count(*) into v_used from public.team_members where team_id = _team_id and has_seat;
    if v_used < v_limit then return true; end if;
  end if;

  if _invite_id is not null then
    update public.team_invites
       set cancelled_at = now(), cancel_reason = 'no_seats'
     where id = _invite_id and cancelled_at is null
     returning * into v_invite;

    if v_invite.id is not null then
      insert into public.team_notices (team_id, kind, payload)
        values (_team_id, 'invite_cancelled_no_seats', jsonb_build_object(
          'invite_id', v_invite.id,
          'email',     v_invite.email,
          'name',      v_invite.invitee_name,
          'seats',     coalesce(v_limit, 1)));
    end if;
  end if;

  return false;
end;
$$;

-- An invitation says whether it's for a seat. The three-argument version goes
-- (two overloads differing only by a defaulted argument are ambiguous to
-- PostgREST); a two- or three-argument call still resolves to this one.
drop function if exists public.create_invite(uuid, text, text);

create or replace function public.create_invite(p_team_id uuid, p_email text, p_name text default '', p_seat boolean default true)
returns public.team_invites language plpgsql security definer set search_path = public, auth as $$
declare
  v_email  text := lower(btrim(coalesce(p_email, '')));
  v_invite public.team_invites;
begin
  if not public.is_team_admin(p_team_id) then
    raise exception 'Only an owner or admin can invite people to this team';
  end if;
  if v_email = '' or position('@' in v_email) = 0 then
    raise exception 'That is not an email address';
  end if;
  if exists (
    select 1 from public.team_members m
    join auth.users u on u.id = m.user_id
    where m.team_id = p_team_id and lower(u.email) = v_email
  ) then
    raise exception 'That address is already in this team';
  end if;

  delete from public.team_invites
   where team_id = p_team_id and lower(email) = v_email and accepted_at is null;

  insert into public.team_invites (team_id, email, invitee_name, invited_by, seat)
    values (p_team_id, v_email, btrim(coalesce(p_name, '')), auth.uid(), coalesce(p_seat, true))
    returning * into v_invite;

  return v_invite;
end;
$$;

-- 0006's, joining with the seat the invitation was for, and saying whether
-- the person holds one.
create or replace function public.accept_invite(p_token uuid)
returns jsonb language plpgsql security definer set search_path = public, auth as $$
declare
  v_uid    uuid := auth.uid();
  v_email  text;
  v_invite public.team_invites;
  v_team   public.teams;
begin
  if v_uid is null then raise exception 'Not authenticated'; end if;
  select lower(u.email) into v_email from auth.users u where u.id = v_uid;

  select * into v_invite from public.team_invites where token = p_token for update;
  if v_invite.id is null then raise exception 'That invitation link is not valid'; end if;
  if v_invite.accepted_at is not null then raise exception 'That invitation has already been used'; end if;
  if v_invite.cancelled_at is not null then
    raise exception 'This team is full. Ask the person who invited you.';
  end if;
  if v_invite.expires_at <= now() then
    raise exception 'That invitation has expired. Ask for a new one.';
  end if;
  if v_email is null or lower(v_invite.email) <> v_email then
    raise exception 'That invitation was sent to %, not to you', v_invite.email;
  end if;

  select * into v_team from public.teams where id = v_invite.team_id;

  if not exists (
    select 1 from public.team_members where team_id = v_invite.team_id and user_id = v_uid
  ) then
    if not public.claim_seat(v_invite.team_id, v_invite.id) then
      return jsonb_build_object('status', 'full', 'team_name', v_team.name);
    end if;
    insert into public.team_members (team_id, user_id, role, has_seat)
      values (v_invite.team_id, v_uid, v_invite.role, v_invite.seat)
      on conflict (team_id, user_id) do nothing;
  end if;
  insert into public.member_prefs (team_id, user_id)
    values (v_invite.team_id, v_uid)
    on conflict (team_id, user_id) do nothing;

  update public.team_invites
     set accepted_at = now(), accepted_user_id = v_uid
   where id = v_invite.id;

  return jsonb_build_object('status', 'joined', 'id', v_team.id, 'name', v_team.name,
    'seat', (select m.has_seat from public.team_members m where m.team_id = v_team.id and m.user_id = v_uid));
end;
$$;

create or replace function public.join_team(p_invite_code text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_uid  uuid := auth.uid();
  v_team public.teams;
begin
  if v_uid is null then raise exception 'Not authenticated'; end if;

  select * into v_team from public.teams where invite_code = upper(trim(p_invite_code));
  if v_team.id is null then raise exception 'Invalid invite code'; end if;

  if not exists (
    select 1 from public.team_members where team_id = v_team.id and user_id = v_uid
  ) then
    if not public.claim_seat(v_team.id) then
      return jsonb_build_object('status', 'full', 'team_name', v_team.name);
    end if;
    -- Always 'member'. Promotion is the owner's call alone.
    insert into public.team_members (team_id, user_id, role)
      values (v_team.id, v_uid, 'member')
      on conflict (team_id, user_id) do nothing;
  end if;
  insert into public.member_prefs (team_id, user_id)
    values (v_team.id, v_uid)
    on conflict (team_id, user_id) do nothing;

  return jsonb_build_object('status', 'joined', 'id', v_team.id, 'name', v_team.name,
    'seat', (select m.has_seat from public.team_members m where m.team_id = v_team.id and m.user_id = v_uid));
end;
$$;

create or replace function public.consume_invite_on_confirm()
returns trigger language plpgsql security definer set search_path = public, auth as $$
declare
  v_token  uuid;
  v_invite public.team_invites;
begin
  if new.email_confirmed_at is null then return new; end if;

  -- Nested, not `tg_op = 'UPDATE' and old.email_confirmed_at ...` — see 0005.
  if tg_op = 'UPDATE' then
    if old.email_confirmed_at is not null then return new; end if;
  end if;

  begin
    v_token := nullif(new.raw_user_meta_data ->> 'invite_token', '')::uuid;
    if v_token is null then return new; end if;

    select * into v_invite
      from public.team_invites
     where token = v_token and accepted_at is null and cancelled_at is null
       and expires_at > now()
       for update;

    if v_invite.id is null then return new; end if;
    if new.email is null or lower(v_invite.email) <> lower(new.email) then return new; end if;

    if not exists (
      select 1 from public.team_members where team_id = v_invite.team_id and user_id = new.id
    ) then
      if not public.claim_seat(v_invite.team_id, v_invite.id) then return new; end if;
      insert into public.team_members (team_id, user_id, role, has_seat)
        values (v_invite.team_id, new.id, v_invite.role, v_invite.seat)
        on conflict (team_id, user_id) do nothing;
    end if;
    insert into public.member_prefs (team_id, user_id)
      values (v_invite.team_id, new.id)
      on conflict (team_id, user_id) do nothing;

    update public.team_invites
       set accepted_at = now(), accepted_user_id = new.id
     where id = v_invite.id;
  exception when others then
    return new;
  end;

  return new;
end;
$$;

-- ── The owner gives and takes seats ──────────────────────────────────────────
create or replace function public.set_member_seat(p_team_id uuid, p_user_id uuid, p_seat boolean)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_row public.team_members;
begin
  if not public.is_team_owner(p_team_id) then
    raise exception 'Only the team''s owner can give or take seats';
  end if;
  update public.team_members
     set has_seat = coalesce(p_seat, false)
   where team_id = p_team_id and user_id = p_user_id
   returning * into v_row;
  if v_row.user_id is null then raise exception 'That person isn''t in this team'; end if;
  return jsonb_build_object('user_id', v_row.user_id, 'has_seat', v_row.has_seat);
end;
$$;

-- ── When the seats drop below the people holding them ────────────────────────
--
-- The owners first, then by when they were seated: whoever is past the plan's
-- seats becomes an observer, and the owners and admins are told who.
create or replace function public.fit_team_seats(p_team_id uuid)
returns int language plpgsql security definer set search_path = public as $$
declare
  v_limit int;
  v_gone  jsonb;
  v_n     int;
begin
  if not public.limits_enforced() then return 0; end if;
  v_limit := public.team_seat_limit(p_team_id);
  if v_limit is null then return 0; end if;

  with ranked as (
    select m.user_id,
           row_number() over (order by case when m.role = 'owner' then 0 else 1 end,
                                       coalesce(m.seated_at, 'infinity'::timestamptz), m.user_id) as rn
      from public.team_members m
     where m.team_id = p_team_id and m.has_seat
  ),
  gone as (
    update public.team_members m
       set has_seat = false
      from ranked r
     where m.team_id = p_team_id and m.user_id = r.user_id and r.rn > v_limit
    returning m.user_id
  )
  select count(*), coalesce(jsonb_agg(coalesce(lower(u.email), '') order by u.email), '[]'::jsonb)
    into v_n, v_gone
    from gone g left join auth.users u on u.id = g.user_id;

  if v_n > 0 then
    insert into public.team_notices (team_id, kind, payload)
      values (p_team_id, 'seats_reduced', jsonb_build_object('seats', v_limit, 'observers', v_gone));
  end if;
  return v_n;
end;
$$;

create or replace function public.fit_seats_on_plan_change()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  perform public.fit_team_seats(new.team_id);
  return null;
end;
$$;

drop trigger if exists subscriptions_fit_seats on public.subscriptions;
create trigger subscriptions_fit_seats after insert or update on public.subscriptions
  for each row execute function public.fit_seats_on_plan_change();

-- For an end that comes by the clock (cancel_at, day 7 of a declined card, a
-- pause's end), with no change to the plan row: every team holding more
-- seats than its plan has.
create or replace function public.fit_all_seats()
returns int language plpgsql set search_path = public as $$
declare
  v_team uuid;
  v_n    int := 0;
begin
  if not public.limits_enforced() then return 0; end if;
  for v_team in
    select m.team_id from public.team_members m
     where m.has_seat
     group by m.team_id
    having count(*) > coalesce(public.team_seat_limit(m.team_id), count(*))
  loop
    v_n := v_n + public.fit_team_seats(v_team);
  end loop;
  return v_n;
end;
$$;

-- ── What the app reads about the plan ────────────────────────────────────────
--
-- 0008's team_entitlements() with four more fields (E6f): whether the caller
-- holds a seat and may do field work now, how many hold seats, and when a
-- pause in Stripe ends Pro (E6c). seats_used stays the people in the team.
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
    'visits_used',  coalesce((
                      select u.visits_started from public.team_usage u
                       where u.team_id = p_team_id
                         and u.period = date_trunc('month', public.local_day(now()))::date
                    ), 0),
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

-- ── The members list, with each one's seat ───────────────────────────────────
drop function if exists public.team_members_list(uuid);
create function public.team_members_list(p_team_id uuid)
returns table (user_id uuid, email text, role text, joined_at timestamptz, has_seat boolean)
language sql security definer set search_path = public as $$
  select m.user_id, u.email::text, m.role, m.created_at, m.has_seat
  from public.team_members m
  join auth.users u on u.id = m.user_id
  where m.team_id = p_team_id
    and public.is_team_member(p_team_id)
  order by case m.role when 'owner' then 0 when 'admin' then 1 else 2 end, m.created_at;
$$;

-- 0005's overview of everyone in the teams the caller runs, with each one's
-- seat (E6f): the Teams page gives and takes seats from it.
drop function if exists public.all_members_overview();
create function public.all_members_overview()
returns table (
  user_id   uuid,
  email     text,
  team_id   uuid,
  team_name text,
  role      text,
  joined_at timestamptz,
  has_seat  boolean
)
language sql security definer set search_path = public, auth as $$
  select m.user_id, u.email::text, m.team_id, t.name, m.role, m.created_at, m.has_seat
  from public.team_members m
  join public.teams t on t.id = m.team_id
  join auth.users u on u.id = m.user_id
  where public.is_team_admin(m.team_id)
  order by t.name,
           case m.role when 'owner' then 0 when 'admin' then 1 else 2 end,
           u.email;
$$;

-- ── Who may call what ────────────────────────────────────────────────────────
revoke execute on function public.all_members_overview()        from public, anon;
grant  execute on function public.all_members_overview()        to authenticated;
revoke execute on function public.is_team_worker(uuid)          from public, anon;
grant  execute on function public.is_team_worker(uuid)          to authenticated;
revoke execute on function public.my_seat(uuid)                 from public, anon;
grant  execute on function public.my_seat(uuid)                 to authenticated;
revoke execute on function public.set_member_seat(uuid, uuid, boolean) from public, anon;
grant  execute on function public.set_member_seat(uuid, uuid, boolean) to authenticated;
revoke execute on function public.team_entitlements(uuid)       from public, anon;
grant  execute on function public.team_entitlements(uuid)       to authenticated;
revoke execute on function public.team_members_list(uuid)       from public, anon;
grant  execute on function public.team_members_list(uuid)       to authenticated;
revoke execute on function public.create_invite(uuid, text, text, boolean) from public, anon;
grant  execute on function public.create_invite(uuid, text, text, boolean) to authenticated;
revoke execute on function public.accept_invite(uuid)           from public, anon;
grant  execute on function public.accept_invite(uuid)           to authenticated;
revoke execute on function public.join_team(text)               from public, anon;
grant  execute on function public.join_team(text)               to authenticated;
revoke execute on function public.set_workflow_interval(uuid, text, uuid, int) from public, anon;
grant  execute on function public.set_workflow_interval(uuid, text, uuid, int) to authenticated;

revoke execute on function public.gate_worker_write()           from public, anon, authenticated, service_role;
revoke execute on function public.gate_team_seats()             from public, anon, authenticated, service_role;
revoke execute on function public.gate_team_invites()           from public, anon, authenticated, service_role;
revoke execute on function public.claim_seat(uuid, uuid)        from public, anon, authenticated, service_role;
revoke execute on function public.consume_invite_on_confirm()   from public, anon, authenticated, service_role;
revoke execute on function public.fit_team_seats(uuid)          from public, anon, authenticated, service_role;
revoke execute on function public.fit_seats_on_plan_change()    from public, anon, authenticated, service_role;
revoke execute on function public.fit_all_seats()               from public, anon, authenticated, service_role;

notify pgrst, 'reload schema';

-- ── Every hour, with the billing notices ─────────────────────────────────────
--
-- 0016 switched Supabase Cron on. A Postgres without it (the local test
-- database) skips this and says so.
do $$
begin
  if exists (select 1 from pg_namespace where nspname = 'cron') then
    perform cron.schedule('pemcora-fit-seats', '37 * * * *', 'select public.fit_all_seats()');
  else
    raise notice 'pg_cron isn''t available on this database: fitting seats hourly isn''t scheduled.';
  end if;
end;
$$;

-- ─────────────────────────────────────────────────────────────────────────────
-- Verification — everyone_seated true, writes_need_a_seat true,
-- files_need_a_seat true, members_cannot_seat_themselves true,
-- invites_say_seat true, tokens_hidden true, scheduled true, enforced false
-- (until the end of E6).
--
-- scheduled reads cron.job through query_to_xml, so this still runs (and
-- says false) on a database without pg_cron.
-- ─────────────────────────────────────────────────────────────────────────────

select
  not exists (select 1 from public.team_members where has_seat and seated_at is null)
                                                                           as everyone_seated,
  (select count(*) from pg_policy
    where polname like '%\_worker\_%' and not polpermissive
      and polrelid in (select c.oid from pg_class c where c.relnamespace = 'public'::regnamespace)) = 30
    and (select count(*) from pg_trigger
          where tgname like '%\_gate\_worker' and not tgisinternal) = 12
                                                                           as writes_need_a_seat,
  (select count(*) from pg_policy
    where polname in ('pemcora_worker_insert', 'pemcora_worker_delete') and not polpermissive) = 2
                                                                           as files_need_a_seat,
  not has_column_privilege('authenticated', 'public.team_members', 'has_seat', 'update')
    and not has_table_privilege('authenticated', 'public.team_members', 'insert')
                                                                           as members_cannot_seat_themselves,
  exists (select 1 from information_schema.columns
           where table_schema = 'public' and table_name = 'team_invites' and column_name = 'seat')
                                                                           as invites_say_seat,
  not has_column_privilege('authenticated', 'public.compliance_items', 'reminder_token', 'select')
    and has_column_privilege('authenticated', 'public.compliance_items', 'next_due_on', 'select')
                                                                           as tokens_hidden,
  case when to_regclass('cron.job') is null then false
       else (xpath('/row/n/text()', query_to_xml(
              $q$select count(*) as n from cron.job
                  where active and jobname = 'pemcora-fit-seats'
                    and command = 'select public.fit_all_seats()'$q$,
              false, true, '')))[1]::text = '1'
  end                                                                      as scheduled,
  (select enforce_limits from public.app_settings)                        as enforced;
