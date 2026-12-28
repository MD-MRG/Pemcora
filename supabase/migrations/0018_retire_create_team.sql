-- ─────────────────────────────────────────────────────────────────────────────
-- 0018 — retire create_team() and the AV fallback (E6)
-- ─────────────────────────────────────────────────────────────────────────────
--
-- Build plan E6. Before B5, the app made a team with create_team(), which knew
-- nothing about packs, so provision_team() gave every new team AV as its
-- starter. B5's sign-up calls create_organisation() instead, which says what
-- the team is (a provider and its starter pack, or a landlord or agency with
-- none). The app hasn't called create_team() since B5 (3 November).
--
--   create_organisation()  makes the team itself, with exactly the rows
--                          create_team() made: the team with its join code,
--                          the creator as owner, their preferences, the
--                          team's settings, and the three template rows the
--                          app seeds from src/data/ on first read. Then, as
--                          before, the account type and the starter pack
--                          (choose_starter_pack() adds the pack's own template
--                          rows). No AV pack to take away first.
--   provision_team()       still gives every new team its plan row (Free), and
--                          no pack: a team without a starter is a landlord or
--                          agency, never an inspecting team on AV by accident.
--   create_team()          retired: it only refuses, and nobody may call it.
--                          Nothing in the app, the functions or the tests
--                          calls it any more. Kept as a refusing shell rather
--                          than dropped, because older files name it: 0008
--                          revokes and grants it (and would fail to re-run
--                          without it), and re-running 0006 would otherwise
--                          make it afresh with Supabase's default grants,
--                          signed-out callers included. As a shell, a re-run
--                          of 0006 keeps it closed to everyone.
--
-- Teams that exist keep everything: their packs, plans and members are not
-- touched.
--
-- Re-running 0006 or 0008 puts the old behaviour back (0008 lets signed-in
-- people call create_team() again); run this again after either, and every
-- file after it, in order, up to 0023 (E6j, E6k).
--
-- Safe to re-run. Applied by M.D. in the Supabase SQL editor, after 0017.

create or replace function public.provision_team()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  insert into public.subscriptions (team_id) values (new.id)
    on conflict (team_id) do nothing;
  return new;
end;
$$;

revoke execute on function public.provision_team() from public, anon, authenticated;

/**
 * Create a team that knows what it is (0006; the sign-up screen calls 0008's
 * overload, which calls this one). Landlord and agency teams get no pack: they
 * receive reports, they do not carry out inspections. A provider must say
 * which pack it starts with.
 */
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

revoke execute on function public.create_organisation(text, text, text, text) from public, anon;
grant  execute on function public.create_organisation(text, text, text, text) to authenticated;

create or replace function public.create_team(p_name text, p_description text default '')
returns public.teams language plpgsql set search_path = public as $$
begin
  raise exception 'create_team() was retired: make a team with create_organisation()'
    using errcode = 'feature_not_supported';
end;
$$;

revoke all on function public.create_team(text, text) from public, anon, authenticated, service_role;

notify pgrst, 'reload schema';

-- ─────────────────────────────────────────────────────────────────────────────
-- Verification — create_team_retired true, no_av_fallback true,
-- signup_open true, enforced false (until the end of E6).
-- ─────────────────────────────────────────────────────────────────────────────

select
  not has_function_privilege('authenticated', 'public.create_team(text, text)', 'execute')
    and not has_function_privilege('anon', 'public.create_team(text, text)', 'execute')
    and not has_function_privilege('service_role', 'public.create_team(text, text)', 'execute')
    and position('retired' in pg_get_functiondef('public.create_team(text, text)'::regprocedure)) > 0
                                                                           as create_team_retired,
  position('team_packs' in pg_get_functiondef('public.provision_team()'::regprocedure)) = 0
                                                                           as no_av_fallback,
  has_function_privilege('authenticated', 'public.create_organisation(text, text, text, text)', 'execute')
    and has_function_privilege('authenticated', 'public.create_organisation(text, text, text, text, text, text[])', 'execute')
    and not has_function_privilege('anon', 'public.create_organisation(text, text, text, text)', 'execute')
                                                                           as signup_open,
  (select enforce_limits from public.app_settings)                        as enforced;
