-- ─────────────────────────────────────────────────────────────────────────────
-- 0019 — a visit keeps the site it was done at (E6)
-- ─────────────────────────────────────────────────────────────────────────────
--
-- Build plan E6 (M.D.'s re-use test, 9 and 10 November). A visit's site can't
-- be swapped (gate_visit_identity, 0006), but the site's own address could be
-- edited, and a report took the address as it is now. So a Free team with its
-- inspection used could rename a site, then send (or export) an old visit
-- there as a report for the new address, dated as the old visit, with nothing
-- counted. M.D. chose (11 November) to close it by keeping the site on the
-- visit, on every plan, since that's what a report should show anyway.
--
--   visits.site    the address, suburb, city, state and postcode, copied
--                  from the site by the database when the visit starts: never
--                  sent by the app. Every visit already there gets the site as
--                  it is now, once.
--
--   Following an edit to the site. While a visit has never been finished, it
--   follows its site, so a typo fixed mid-visit reaches the report. Once
--   finished, it still follows for 7 days (the same window as dates, 0006),
--   until a report for it is sent or exported: a typo noticed straight away
--   can be fixed, but a report that went out for one address can't be followed
--   by one for another. After that it's fixed, so a visit reopened later keeps
--   the address it was done at. A new address is a new visit.
--
--   Nobody signed in may change it: only the database's own copy from the
--   site. The app reads it, and its reports and PDFs use it.
--
--   A sent report copies the visit's site (report_deliveries.site), not the
--   site as it is now, whatever send_report() looked up.
--
--   A send and a rename at the same moment queue on the visit row (E6c, from
--   the pre-E6 review's L1): whichever is first decides, and the other sees
--   it. Without that, the send could copy the old address while the rename,
--   not yet seeing the delivery, moved the visit to the new one, and a second
--   send would go out for that.
--
-- The client's name isn't kept: a renamed client is still the same property.
--
-- Safe to re-run. Applied by M.D. in the Supabase SQL editor, after 0018.

alter table public.visits add column if not exists site jsonb;

-- The parts of a site a report shows, as send_report() has always copied them.
create or replace function public._site_of(p_location_id uuid)
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
           'address',  l.address, 'suburb',   l.suburb, 'city', l.city,
           'state',    l.state,   'postcode', l.postcode)
    from public.locations l
   where l.id = p_location_id;
$$;

-- ── When a visit starts ──────────────────────────────────────────────────────

create or replace function public.keep_visit_site()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  new.site := public._site_of(new.location_id);
  return new;
end;
$$;

drop trigger if exists visits_keep_site on public.visits;
create trigger visits_keep_site before insert on public.visits
  for each row execute function public.keep_visit_site();

-- ── Nobody signed in changes it ──────────────────────────────────────────────
--
-- Only the database's own copy may: keep_visit_site() and sync_visit_sites()
-- below run as their owner. Sending the same value back (an upsert) passes.
create or replace function public.gate_visit_site()
returns trigger language plpgsql set search_path = public as $$
begin
  if new.site is distinct from old.site and current_user in ('authenticated', 'anon', 'service_role') then
    raise exception 'A visit keeps the site it was done at. Edit the site, or start a new visit.'
      using errcode = 'check_violation', hint = 'visit_site';
  end if;
  return new;
end;
$$;

drop trigger if exists visits_gate_site on public.visits;
create trigger visits_gate_site before update of site on public.visits
  for each row execute function public.gate_visit_site();

-- ── Following an edit to the site, while it honestly can ─────────────────────

create or replace function public.sync_visit_sites()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  v_site jsonb := public._site_of(new.id);
begin
  -- A report being sent for one of these visits right now holds its visit row
  -- (delivery_visit_site() below). Wait for it, then decide in a new statement
  -- that sees its delivery (E6c, L1), so a send and a rename at the same
  -- moment can't give two addresses for one visit. In id order, so two edits
  -- of the same site queue rather than deadlock.
  perform 1 from public.visits v where v.location_id = new.id order by v.id for no key update;

  update public.visits v
     set site = v_site
   where v.location_id = new.id
     and v.site is distinct from v_site
     and (
       v.first_completed_at is null
       or (coalesce(v.completion_recorded_at, v.first_completed_at) > now() - interval '7 days'
           and not exists (select 1 from public.report_deliveries d where d.visit_id = v.id)
           and not exists (select 1 from public.visit_exports e where e.visit_id = v.id))
     );
  return null;
end;
$$;

drop trigger if exists locations_sync_visit_sites on public.locations;
create trigger locations_sync_visit_sites
  after update of address, suburb, city, state, postcode on public.locations
  for each row execute function public.sync_visit_sites();

-- ── A sent report copies the visit's site ────────────────────────────────────

create or replace function public.delivery_visit_site()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  v_site jsonb;
begin
  -- Held until the send commits, so a rename of the site waits for it and
  -- then sees this delivery (E6c, L1). For no key update: the visit's own
  -- foreign-key locks (its rooms, its photos) aren't blocked by it.
  select site into v_site from public.visits where id = new.visit_id for no key update;
  if v_site is not null then new.site := v_site; end if;
  return new;
end;
$$;

drop trigger if exists report_deliveries_visit_site on public.report_deliveries;
create trigger report_deliveries_visit_site before insert on public.report_deliveries
  for each row execute function public.delivery_visit_site();

-- _site_of() is a definer that returns any site's address by id; nothing but
-- these triggers calls it, so the service-role key may not either (E6c, S2).
revoke execute on function public._site_of(uuid)           from public, anon, authenticated, service_role;
revoke execute on function public.keep_visit_site()       from public, anon, authenticated;
revoke execute on function public.gate_visit_site()       from public, anon, authenticated;
revoke execute on function public.sync_visit_sites()      from public, anon, authenticated;
revoke execute on function public.delivery_visit_site()   from public, anon, authenticated;

-- ── Every visit already there: the site as it is now, once ──────────────────
update public.visits v
   set site = public._site_of(v.location_id)
 where v.site is null;

notify pgrst, 'reload schema';

-- ─────────────────────────────────────────────────────────────────────────────
-- Verification — every_visit_has_site true, kept_on_start true,
-- members_cannot_change true, reports_copy_it true, lookup_closed true,
-- enforced false (until the end of E6).
-- ─────────────────────────────────────────────────────────────────────────────

select
  not exists (select 1 from public.visits where site is null)            as every_visit_has_site,
  exists (select 1 from pg_trigger where tgname = 'visits_keep_site' and not tgisinternal)
    and exists (select 1 from pg_trigger where tgname = 'locations_sync_visit_sites' and not tgisinternal)
                                                                           as kept_on_start,
  exists (select 1 from pg_trigger where tgname = 'visits_gate_site' and not tgisinternal)
                                                                           as members_cannot_change,
  exists (select 1 from pg_trigger where tgname = 'report_deliveries_visit_site' and not tgisinternal)
                                                                           as reports_copy_it,
  not has_function_privilege('service_role', 'public._site_of(uuid)', 'execute')
                                                                           as lookup_closed,
  (select enforce_limits from public.app_settings)                        as enforced;
