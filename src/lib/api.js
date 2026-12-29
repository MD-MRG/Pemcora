// The Supabase data layer.
//
// The database is snake_case and fully normalised; the app's components speak
// camelCase and expect the nested shape that clientStore.js has always handed
// them:
//
//   Client   { id, name, locations: [Location] }
//   Location { id, address, suburb, city, state, postcode, floors: [Floor] }
//   Floor    { id, label, rooms: [Room] }
//   Room     { id, name, planNumber }
//
// Keeping that shape is deliberate: the pages, the duplicate-detection logic and
// the report builder were all written against it, and none of them should have
// to change because the rows now live in Postgres. This file is the seam
// clientStore.js promised in its header comment.
//
// Every function throws on error rather than returning a result object. The
// callers already have Notice/ConfirmDialog for surfacing failures, and a thrown
// PostgrestError carries the code (42501 for a privilege failure, 23505 for a
// unique-index collision) that tells the difference between "you may not" and
// "that already exists".

import { supabase, emailRedirectUrl, inviteUrl } from './supabase.js'

// ─────────────────────────────────────────────────────────────────────────────
// Row → app mappers
// ─────────────────────────────────────────────────────────────────────────────

const byPosition = (a, b) => (a.position ?? 0) - (b.position ?? 0)

// A friendlier message that keeps its code, which is what saveErrors.js goes by.
const coded = (message, code) => Object.assign(new Error(message), { code })

const PARENT = {
  clients: 'client',
  locations: 'site',
  floors: 'floor',
  rooms: 'room',
  visits: 'visit',
  assets: 'item',
}

/**
 * The security rules check that a new row hangs off a parent in the same team, and
 * they answer before the foreign key does. So a parent deleted on another device
 * comes back as "not allowed" (42501), not as a missing parent (23503), and the save
 * queue would keep trying a save that can never land. Looking for the parent tells
 * the two apart without reading the message: a missing one is reported with the code
 * that means it. Still there, or no way to look, and the refusal stands.
 *
 * Found by tests/offline-e2e.mjs against the real database. The stand-in in
 * tests/fake-server.mjs answers as this function does.
 */
async function whenParentGone(error, parents) {
  if (error?.code !== '42501') return error
  for (const [table, id] of parents) {
    if (!id) continue
    const { data, error: lookError } = await supabase.from(table).select('id').eq('id', id).maybeSingle()
    if (lookError) return error
    if (!data) return coded(`The ${PARENT[table]} this was saved under has been deleted.`, '23503')
  }
  return error
}

const roomFromRow = r => ({
  id: r.id,
  name: r.name ?? '',
  planNumber: r.plan_number ?? '',
  // A key from the pack, such as 'bedroom': it switches sections on and is what
  // coverage rules count by. Blank on a room nobody has typed.
  roomType: r.room_type ?? '',
  position: r.position ?? 0,
})

const roomToRow = (r, floorId, teamId, position) => ({
  ...(r.id ? { id: r.id } : {}),
  floor_id: floorId,
  team_id: teamId,
  name: r.name ?? '',
  plan_number: r.planNumber ?? '',
  room_type: r.roomType ?? '',
  position: position ?? r.position ?? 0,
})

const floorFromRow = r => ({
  id: r.id,
  label: r.label ?? '',
  position: r.position ?? 0,
  rooms: (r.rooms ?? []).sort(byPosition).map(roomFromRow),
})

const floorToRow = (f, locationId, teamId, position) => ({
  ...(f.id ? { id: f.id } : {}),
  location_id: locationId,
  team_id: teamId,
  label: f.label ?? '',
  position: position ?? f.position ?? 0,
})

const locationFromRow = r => ({
  id: r.id,
  clientId: r.client_id,
  address: r.address ?? '',
  suburb: r.suburb ?? '',
  city: r.city ?? '',
  state: r.state ?? '',
  postcode: r.postcode ?? '',
  floors: (r.floors ?? []).sort(byPosition).map(floorFromRow),
})

const locationToRow = l => ({
  address: l.address ?? '',
  suburb: l.suburb ?? '',
  city: l.city ?? '',
  state: l.state ?? '',
  postcode: l.postcode ?? '',
})

const clientFromRow = r => ({
  id: r.id,
  name: r.name ?? '',
  // Who reports and re-check reminders go to, and whether this client gets
  // reminders at all (0007).
  contactName: r.contact_name ?? '',
  contactEmail: r.contact_email ?? '',
  contactPhone: r.contact_phone ?? '',
  remindersEnabled: r.reminders_enabled ?? true,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
  locations: (r.locations ?? []).map(locationFromRow),
})

// The app's three room states are 'not-started' | 'in-progress' | 'complete';
// the database column only permits the latter two. That is not a mismatch to
// paper over — 'not-started' is precisely the absence of a visit_rooms row, so
// a room nobody has touched costs nothing to store. Only the hyphen differs.
const statusFromRow = s => (s === 'in_progress' ? 'in-progress' : 'complete')
const statusToRow = s => (s === 'complete' ? 'complete' : 'in_progress')

const visitRoomFromRow = r => ({
  id: r.id,
  visitId: r.visit_id,
  roomId: r.room_id,
  roomName: r.room_name ?? '',
  planNumber: r.plan_number ?? '',
  floorLabel: r.floor_label ?? '',
  position: r.position ?? 0,
  results: r.results ?? {},
  readings: r.readings ?? {},
  troubleshooting: r.troubleshooting ?? {},
  // `sections` in the app, `sections_enabled` in the database — the column name
  // says what the value means, the app name is what the components already use.
  sections: r.sections_enabled ?? {},
  comments: r.comments ?? '',
  status: statusFromRow(r.status),
  fails: r.fails ?? 0,
  template: r.template ?? {},
  updatedAt: r.updated_at,
})

const visitRoomToRow = e => ({
  room_name: e.roomName ?? '',
  plan_number: e.planNumber ?? '',
  floor_label: e.floorLabel ?? '',
  position: e.position ?? 0,
  results: e.results ?? {},
  readings: e.readings ?? {},
  troubleshooting: e.troubleshooting ?? {},
  sections_enabled: e.sections ?? {},
  comments: e.comments ?? '',
  status: statusToRow(e.status),
  fails: e.fails ?? 0,
  template: e.template ?? {},
})

const visitFromRow = r => ({
  id: r.id,
  locationId: r.location_id,
  kind: r.kind,
  technician: r.technician ?? '',
  startedAt: r.started_at,
  completedAt: r.completed_at,
  // Set once a visit has been completed. On an open visit, that makes it a
  // correction being made to an earlier inspection, not a new one.
  firstCompletedAt: r.first_completed_at ?? null,
  // The site as it was when the visit was done (0019): the database copies it at
  // the start and keeps it, so a report shows where the inspection happened even
  // after the site is edited. Never sent back.
  site: r.site ?? null,
  createdBy: r.created_by,
  exportPreference: r.export_preference ?? null,
  // The whole-site step: sections done once per visit, and those repeated for
  // each item at the site. Shaped like a room (testTypes.js).
  siteResults: r.site_results ?? {},
  // The technician's declaration and signature at sign-off (C1), as the database
  // stamped it: who was signed in and when it was saved are added there.
  outcome: r.outcome ?? null,
  signoff: r.signoff ?? null,
  rooms: Object.fromEntries(
    (r.visit_rooms ?? [])
      .filter(vr => vr.room_id)
      .map(vr => [vr.room_id, visitRoomFromRow(vr)]),
  ),
  exports: (r.visit_exports ?? [])
    .map(x => ({
      id: x.id,
      revision: x.revision,
      filename: x.filename ?? '',
      createdAt: x.exported_at,
    }))
    .sort((a, b) => a.revision - b.revision),
})

const settingsFromRow = r => ({
  company: r.company ?? {},
  remindersEnabled: r.reminders_enabled ?? true,
  logoFull: r.logo_full ?? null,
  logoCollapsed: r.logo_collapsed ?? null,
  plate: r.plate ?? 'brass',
})

const settingsToRow = s => {
  const row = {}
  if ('company' in s) row.company = s.company ?? {}
  if ('logoFull' in s) row.logo_full = s.logoFull ?? null
  if ('logoCollapsed' in s) row.logo_collapsed = s.logoCollapsed ?? null
  if ('plate' in s) row.plate = s.plate ?? 'brass'
  if ('remindersEnabled' in s) row.reminders_enabled = s.remindersEnabled !== false
  return row
}

// ─────────────────────────────────────────────────────────────────────────────
// Accounts — the one call made before anybody is signed in
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Is there an account for this address?
 *
 * `resetPasswordForEmail` deliberately reports success either way, so that a
 * stranger cannot use the reset form to discover who has an account. Answering
 * the question directly gives that up: this RPC is an enumeration oracle, and
 * that is a considered trade, not an oversight — a technician who mistypes
 * their address on a job site otherwise waits for an email that will never
 * arrive, with nothing on screen to say why.
 *
 * The RPC is rate-limited per caller in 0004 to keep it from being scraped.
 */
export async function emailIsRegistered(email) {
  const { data, error } = await supabase.rpc('email_is_registered', {
    p_email: String(email ?? '').trim(),
  })
  if (error) throw error
  return Boolean(data)
}

// ─────────────────────────────────────────────────────────────────────────────
// Team settings, templates and per-member preferences
// ─────────────────────────────────────────────────────────────────────────────

export async function getTeamSettings(teamId) {
  const { data, error } = await supabase
    .from('team_settings')
    .select('*')
    .eq('team_id', teamId)
    .single()
  if (error) throw error
  return settingsFromRow(data)
}

// Admin-only at the database. A member calling this gets a zero-row update
// rather than an error — PostgREST reports RLS-filtered updates as success — so
// ask for the row back and treat "nothing returned" as the refusal it is.
export async function updateTeamSettings(teamId, patch) {
  const { data, error } = await supabase
    .from('team_settings')
    .update(settingsToRow(patch))
    .eq('team_id', teamId)
    .select()
  if (error) throw error
  if (!data?.length) throw coded('Only an admin can change the company settings.', '42501')
  return settingsFromRow(data[0])
}

export async function getTemplates(teamId) {
  const { data, error } = await supabase
    .from('team_templates')
    .select('kind, template')
    .eq('team_id', teamId)
  if (error) throw error
  return Object.fromEntries(data.map(r => [r.kind, r.template ?? {}]))
}

export async function saveTemplate(teamId, kind, template) {
  const { data, error } = await supabase
    .from('team_templates')
    .update({ template })
    .eq('team_id', teamId)
    .eq('kind', kind)
    .select()
  if (error) throw error
  if (!data?.length) throw coded('Only an admin can change the shared test lists.', '42501')
  return data[0].template
}

// A new team's template rows start empty on purpose — the pack files
// in src/data/packs/ are the single source of truth, and the app seeds from them on
// first load. Anything already filled in is left alone, so this is safe to call
// on every boot and two technicians starting at once cannot clobber each other.
export async function seedTemplatesIfEmpty(teamId, seedByKind) {
  const existing = await getTemplates(teamId)
  const blank = kind => !existing[kind] || Object.keys(existing[kind]).length === 0
  const todo = Object.keys(seedByKind).filter(blank)
  if (!todo.length) return existing
  for (const kind of todo) {
    await saveTemplate(teamId, kind, seedByKind[kind])
  }
  return { ...existing, ...Object.fromEntries(todo.map(k => [k, seedByKind[k]])) }
}

export async function getMemberPrefs(teamId, userId) {
  const { data, error } = await supabase
    .from('member_prefs')
    .select('*')
    .eq('team_id', teamId)
    .eq('user_id', userId)
    .maybeSingle()
  if (error) throw error
  // The licence number is the member's own (0007): set in Settings, filled in
  // at sign-off.
  return { defaultTechnician: data?.default_technician ?? '', licenceNumber: data?.licence_number ?? '' }
}

// Only the fields in `patch` are written, so saving the licence number never
// blanks the technician's name, or the other way round.
export async function saveMemberPrefs(teamId, userId, patch) {
  const row = { team_id: teamId, user_id: userId }
  if ('defaultTechnician' in patch) row.default_technician = patch.defaultTechnician ?? ''
  if ('licenceNumber' in patch) row.licence_number = patch.licenceNumber ?? ''
  const { error } = await supabase.from('member_prefs').upsert(row, { onConflict: 'team_id,user_id' })
  if (error) throw error
}

// ─────────────────────────────────────────────────────────────────────────────
// Entitlements
// ─────────────────────────────────────────────────────────────────────────────

// Null if this person isn't in the team. A null limit is no limit.
export async function getEntitlements(teamId) {
  // Room photos are asked for beside the rest (0022): team_entitlements() is
  // Phase E's to change, so it isn't touched for them.
  const [{ data, error }, roomPhotos] = await Promise.all([
    supabase.rpc('team_entitlements', { p_team_id: teamId }),
    roomPhotosAllowed(teamId),
  ])
  if (error) throw error
  if (!data) return null
  return {
    enforced: !!data.enforced,
    accountType: data.account_type ?? 'provider',
    plan: data.plan ?? 'free',
    isPro: !!data.is_pro,
    seatLimit: data.seat_limit ?? null,
    seatsUsed: Number(data.seats_used ?? 0),
    // E6e/E6f: a seat to do field work. A database without 0020 says nothing, and
    // nothing said means a seat, as every member had one before.
    seatsHeld: Number(data.seats_held ?? data.seats_used ?? 0),
    hasSeat: data.has_seat ?? true,
    worker: data.worker ?? true,
    pausedUntil: data.paused_until ?? null,
    // E6g/E6h: no free inspection here because another Free team of the owner's has it.
    freeElsewhere: !!data.free_elsewhere,
    visitLimit: data.visit_limit ?? null,
    visitsUsed: Number(data.visits_used ?? 0),
    packs: data.packs ?? ['core'],
    pastDueUntil: data.past_due_until ?? null,
    cancelAt: data.cancel_at ?? null,
    importUsed: !!data.import_used,
    openVisits: Number(data.open_visits ?? 0),
    starterPack: data.starter_pack ?? null,
    starterInUse: !!data.starter_in_use,
    roomPhotos,
  }
}

// ── Billing (E1d): the `billing` Edge Function (E1c) ──────────────────────────

/**
 * Asks the billing function. Its refusals keep their code (`not_admin`,
 * `use_portal`, `packs_need_pro`, …). A function that isn't deployed yet reads as
 * `not_set_up`, and no signal as `offline`, so the page can say so plainly.
 */
async function billing(body) {
  if (!supabase) throw Object.assign(new Error('Upgrading isn’t available yet.'), { code: 'not_set_up' })
  let data
  let error
  try {
    ;({ data, error } = await supabase.functions.invoke('billing', { body: { ...body, appUrl: emailRedirectUrl() } }))
  } catch (e) {
    error = e
  }
  if (!error) return data
  const said = await error.context?.json?.().catch(() => null)
  if (said?.error) throw Object.assign(new Error(said.error), { code: said.code ?? null })
  if (navigator.onLine === false || error.name === 'FunctionsFetchError' || error.name === 'FunctionsRelayError') {
    throw Object.assign(new Error('Billing needs a connection.'), { code: 'offline' })
  }
  if (error.context?.status === 404) throw Object.assign(new Error('Upgrading isn’t available yet.'), { code: 'not_set_up' })
  throw error
}

/** What Pro and each pack cost, from Stripe: { currency, pro, packs: { id: amount } }, in cents. */
export const getPrices = () => billing({ action: 'prices' })

/** Checkout for Pro (seats) and packs, or packs added to the team's subscription: { url } or { added }. */
export const startCheckout = (teamId, { seats = null, packs = [] } = {}) =>
  billing({ action: 'checkout', teamId, seats, packs })

/** Stripe's customer portal for the team: { url }. */
export const openBillingPortal = teamId => billing({ action: 'portal', teamId })

/** The number of Pro seats (E6d): more is charged at once; fewer no lower than the people holding them. { seats }. */
export const changeSeats = (teamId, seats) => billing({ action: 'seats', teamId, seats })

/** The packs the team picked at sign-up, before billing existed (B5). */
export async function wantedAddons(teamId) {
  const { data, error } = await supabase.from('teams').select('addons_wanted').eq('id', teamId).maybeSingle()
  if (error) throw error
  return data?.addons_wanted ?? []
}

// ── Team notices (E5c) ───────────────────────────────────────────────────────

/**
 * The notices not dismissed yet, newest first, for every team the person owns or
 * runs: the database shows each team's notices to its owners and admins only.
 */
export async function listNotices() {
  const { data, error } = await supabase
    .from('team_notices')
    .select('id, team_id, kind, payload, created_at')
    .is('read_at', null)
    .order('created_at', { ascending: false })
    .limit(50)
  if (error) throw error
  return (data ?? []).map(n => ({
    id: n.id,
    teamId: n.team_id,
    kind: n.kind,
    payload: n.payload ?? {},
    createdAt: n.created_at,
  }))
}

/** Dismissed: read_at is the one thing an owner or admin may change on a notice. */
export async function dismissNotice(id) {
  const { error } = await supabase.from('team_notices').update({ read_at: new Date().toISOString() }).eq('id', id)
  if (error) throw error
}

// Owner or admin. Refused with the plan's code once the old pack has been used.
export async function chooseStarterPack(teamId, packId) {
  const { error } = await supabase.rpc('choose_starter_pack', {
    p_team_id: teamId,
    p_pack_id: packId,
  })
  if (error) throw error
}

// ─────────────────────────────────────────────────────────────────────────────
// Members
// ─────────────────────────────────────────────────────────────────────────────

export async function listMembers(teamId) {
  const { data, error } = await supabase.rpc('team_members_list', { p_team_id: teamId })
  if (error) throw error
  return data.map(m => ({
    userId: m.user_id,
    email: m.email,
    role: m.role,
    joinedAt: m.joined_at,
    hasSeat: m.has_seat ?? true, // E6f; nothing said is a seat
  }))
}

// Roles move ONLY through these RPCs. There is no UPDATE policy on
// team_members and `authenticated` has UPDATE revoked on it, so a direct table
// write would fail — but the real reason is that RLS cannot restrict which
// columns an UPDATE touches, which would make any self-update policy a route to
// role='owner'. PM v2 patched the table directly; do not copy that here.
export async function setMemberRole(teamId, userId, role) {
  const { error } = await supabase.rpc('set_member_role', {
    p_team_id: teamId,
    p_user_id: userId,
    p_role: role,
  })
  if (error) throw error
}

export async function transferOwnership(teamId, userId) {
  const { error } = await supabase.rpc('transfer_ownership', {
    p_team_id: teamId,
    p_user_id: userId,
  })
  if (error) throw error
}

// Every account in every team you administer — the Teams page roster. Distinct
// from listMembers, which answers the same question for one team.
export async function listAllMembers() {
  const { data, error } = await supabase.rpc('all_members_overview')
  if (error) throw error
  return data.map(m => ({
    userId: m.user_id,
    email: m.email,
    teamId: m.team_id,
    teamName: m.team_name,
    role: m.role,
    joinedAt: m.joined_at,
    // E6f. Nothing said (a database without 0020) is a seat, as everyone had one.
    hasSeat: m.has_seat ?? true,
  }))
}

/** The owner gives or takes a member's seat (E6e). Giving one when every seat is taken is refused with the plan's code. */
export async function setMemberSeat(teamId, userId, seat) {
  const { error } = await supabase.rpc('set_member_seat', { p_team_id: teamId, p_user_id: userId, p_seat: !!seat })
  if (error) throw error
}

// Owner of both teams, and never a team's own owner. Their clients and visits
// do not travel with them — those belong to the team — so this changes only
// which work they can see.
export async function moveMember(userId, fromTeamId, toTeamId) {
  const { error } = await supabase.rpc('move_member', {
    p_user_id: userId,
    p_from_team_id: fromTeamId,
    p_to_team_id: toTeamId,
  })
  if (error) throw error
}

export async function removeMember(teamId, userId) {
  const { data, error } = await supabase
    .from('team_members')
    .delete()
    .eq('team_id', teamId)
    .eq('user_id', userId)
    .select()
  if (error) throw error
  if (!data?.length) throw new Error('You do not have permission to remove that person.')
}

// ─────────────────────────────────────────────────────────────────────────────
// Teams and invitations
// ─────────────────────────────────────────────────────────────────────────────

// A new team that knows what it is. All six arguments, because the sign-up function
// is the overload in 0008 that takes all six.
// `forPro` (E6h): the person already has a Free team of this kind (D11), and this one
// goes straight to Checkout. Made anyway; no free inspection until it's paid (0021).
export async function createOrganisation({ name, description, accountType, packId, state, addons, forPro = false }) {
  const { data, error } = await supabase.rpc(forPro ? 'create_organisation_for_pro' : 'create_organisation', {
    p_name: name,
    p_account_type: accountType,
    p_pack_id: packId ?? null,
    p_description: description ?? '',
    p_state: state ?? null,
    p_addons: addons ?? [],
  })
  if (error) throw error
  return data
}

// Admin-only at the database, and reported the same way as team_settings: RLS
// turns a refused update into zero rows rather than an error.
export async function updateTeam(teamId, patch) {
  const row = {}
  if ('name' in patch) row.name = String(patch.name ?? '').trim()
  if ('description' in patch) row.description = String(patch.description ?? '').trim()
  const { data, error } = await supabase.from('teams').update(row).eq('id', teamId).select()
  if (error) throw error
  if (!data?.length) throw new Error('Only an owner or admin can change this team.')
  return { name: data[0].name, description: data[0].description ?? '' }
}

const inviteFromRow = i => ({
  id: i.id,
  email: i.email,
  token: i.token,
  createdAt: i.created_at,
  expiresAt: i.expires_at,
  acceptedAt: i.accepted_at,
  // E6e: for a seat, or as an observer. Nothing said is a seat.
  seat: i.seat ?? true,
})

// Returns the token as well as the row: whoever asked for the invitation is
// the one who has to deliver it. `seat` false invites an observer (Pro only, E6e);
// only then is it sent, so a database without 0020 is asked as before.
export async function createInvite(teamId, email, seat = true) {
  const { data, error } = await supabase.rpc('create_invite', {
    p_team_id: teamId,
    p_email: email,
    ...(seat ? {} : { p_seat: false }),
  })
  if (error) throw error
  return inviteFromRow(data)
}

/**
 * Invite somebody and, if there is a mailer, email them the link.
 *
 * Falls all the way back to createInvite when the function is not deployed.
 * That is not defensive padding — the Edge Function is deployed separately from
 * the app, so there is a window where the built site is ahead of it, and an
 * invitation that has to be copied by hand is a great deal better than a button
 * that fails.
 *
 * Always returns { link, emailed }: the caller says "emailed to them" or "send
 * them this" from the same shape, and never claims an email that did not go.
 */
export async function sendInvite(teamId, email, { seat = true } = {}) {
  try {
    const { data, error } = await supabase.functions.invoke('send-invite', {
      body: { teamId, email, appUrl: emailRedirectUrl(), ...(seat ? {} : { seat: false }) },
    })
    // A non-2xx carries our own { error } body, which is the useful message —
    // FunctionsHttpError's own text is only ever "non-2xx status code". The code and
    // hint come with it, which is how a full team is told from any other refusal.
    if (error) {
      const said = await error.context?.json?.().catch(() => null)
      if (said?.error) {
        throw Object.assign(new Error(said.error), { code: said.code, hint: said.hint })
      }
      throw error
    }
    return { link: data.link, emailed: Boolean(data.emailed), email: data.email ?? email }
  } catch (e) {
    // Only a missing or unreachable function falls through to the direct RPC.
    // A refusal — not an admin, address already in the team — is a real answer
    // and has to surface, not be quietly retried into the same refusal.
    if (e instanceof Error && !/fetch|network|Failed to send|not found/i.test(e.message)) throw e
    const invite = await createInvite(teamId, email, seat)
    return { link: inviteUrl(invite.token), emailed: false, email: invite.email }
  }
}

/**
 * Delete the account itself, not just the membership.
 *
 * Needs the service-role key, so it can only happen in an Edge Function. The
 * guards live there too — owner of the team, target owns nothing, target is in
 * no other team — because they are decisions about the whole database rather
 * than about one team's rows.
 */
export async function deleteAccount(userId, teamId) {
  const { data, error } = await supabase.functions.invoke('delete-account', {
    body: { userId, teamId },
  })
  if (error) {
    const said = await error.context?.json?.().catch(() => null)
    throw new Error(said?.error ?? 'Deleting the account failed. Is the function deployed?')
  }
  if (!data?.deleted) throw new Error(data?.error ?? 'Deleting the account failed.')
}

// Outstanding only. A spent invitation is history, and the person is in the
// roster below it by then anyway.
export async function listInvites(teamId) {
  const { data, error } = await supabase
    .from('team_invites')
    .select('*')
    .eq('team_id', teamId)
    .is('accepted_at', null)
    .order('created_at', { ascending: false })
  if (error) throw error
  return data.map(inviteFromRow)
}

export async function revokeInvite(inviteId) {
  const { data, error } = await supabase
    .from('team_invites')
    .delete()
    .eq('id', inviteId)
    .select()
  if (error) throw error
  if (!data?.length) throw new Error('You do not have permission to revoke that invitation.')
}

// Callable with no session — it is what the sign-up screen asks before anyone
// has an account. Returns null for a token that never existed.
export async function previewInvite(token) {
  const { data, error } = await supabase.rpc('invite_preview', { p_token: token })
  if (error) throw error
  const row = data?.[0]
  return row
    ? { email: row.email, teamName: row.team_name, expired: row.expired, accepted: row.accepted }
    : null
}

// For somebody who already has an account. A new account gets its membership
// from the confirm trigger instead, since that is when the address is proven.
//
// Once the editions migration is in, a team with no seat left answers
// { status: 'full' } rather than an error — an error would undo the cancelled
// invitation and the notice to the admins. Before it, the answer is the team
// row itself, which has no status and is read the same way.
export async function acceptInvite(token) {
  const { data, error } = await supabase.rpc('accept_invite', { p_token: token })
  if (error) throw error
  if (data?.status === 'full') throw new Error('This team is full. Ask the person who invited you.')
  return { id: data.id, name: data.name }
}

/**
 * Opens the team's one-time window for importing older work. Owner only.
 *
 * Returns 'open' (until the time given), 'used' when the team has had its
 * window, or 'unavailable' before the editions migration exists, when there is
 * no window and no date check to need one. Anything else is a real refusal and
 * is thrown.
 */
export async function openImportWindow(teamId) {
  const { data, error } = await supabase.rpc('open_import_window', { p_team_id: teamId })
  if (!error) return { status: 'open', until: data }
  if (error.code === 'PT409') return { status: 'used' }
  if (error.code === 'PGRST202') return { status: 'unavailable' }
  throw error
}

// ─────────────────────────────────────────────────────────────────────────────
// Clients → locations → floors → rooms
// ─────────────────────────────────────────────────────────────────────────────

// One round trip for the whole tree. The nesting is what the components expect,
// and a site with a few hundred rooms is still a small payload.
const CLIENT_TREE = '*, locations(*, floors(*, rooms(*)))'

export async function listClients(teamId) {
  const { data, error } = await supabase
    .from('clients')
    .select(CLIENT_TREE)
    .eq('team_id', teamId)
    .order('name', { ascending: true })
  if (error) throw error
  return data.map(clientFromRow)
}

export async function getClient(clientId) {
  const { data, error } = await supabase
    .from('clients')
    .select(CLIENT_TREE)
    .eq('id', clientId)
    .single()
  if (error) throw error
  return clientFromRow(data)
}

// 23505 is a unique-index violation. The app checks for duplicates before
// writing, but two technicians on two devices can pass that check at the same
// moment; the index is what actually decides, so name the collision rather than
// surfacing a raw Postgres error.
const isDuplicate = e => e?.code === '23505'

// `id` is supplied by the caller, not left to gen_random_uuid(). The app mints
// uuids client-side and hands them to React as keys and to the cache as the
// identity of every row; if Postgres generated its own, the cache and the
// database would disagree about what a thing is called and every subsequent
// update would silently address a row that does not exist.
//
// It also makes these inserts safe to repeat. A save can land with the answer lost
// on the way back, and then it is sent again: the row's own id is what says "this
// is the one you already made" rather than "someone else has that name".
export async function createClient(teamId, name, id) {
  const { data, error } = await supabase
    .from('clients')
    .insert({ ...(id ? { id } : {}), team_id: teamId, name: String(name ?? '').trim() })
    .select(CLIENT_TREE)
    .single()
  if (isDuplicate(error)) {
    if (id) {
      const { data: mine } = await supabase
        .from('clients')
        .select(CLIENT_TREE)
        .eq('id', id)
        .maybeSingle()
      if (mine) return clientFromRow(mine)
    }
    throw coded(`A client named "${name}" already exists.`, '23505')
  }
  if (error) throw error
  return clientFromRow(data)
}

export async function renameClient(clientId, name) {
  const { error } = await supabase
    .from('clients')
    .update({ name: String(name ?? '').trim() })
    .eq('id', clientId)
  if (isDuplicate(error)) throw coded(`A client named "${name}" already exists.`, '23505')
  if (error) throw error
}

// A client's contact and reminders switch, each with what a blank is stored as.
// The name has renameClient, which names a duplicate.
export const CLIENT_DETAILS = {
  contactName: ['contact_name', ''],
  contactEmail: ['contact_email', ''],
  contactPhone: ['contact_phone', ''],
  remindersEnabled: ['reminders_enabled', true],
}

/**
 * Sends only the details in `patch`, trimmed, so two devices changing different
 * ones both keep theirs. A client deleted on another device has nothing left to
 * save, as with renameClient: it is gone from the next load.
 */
export async function updateClientDetails(clientId, patch) {
  const row = Object.fromEntries(
    Object.entries(CLIENT_DETAILS)
      .filter(([key]) => key in patch)
      .map(([key, [column, blank]]) => {
        const value = patch[key] ?? blank
        return [column, typeof value === 'string' ? value.trim() : value]
      }),
  )
  const { error } = await supabase.from('clients').update(row).eq('id', clientId)
  if (error) throw error
}

export async function deleteClient(clientId) {
  const sites = await supabase.from('locations').select('floors(rooms(id))').eq('client_id', clientId)
  if (sites.error) throw sites.error
  await removeRoomPhotoFiles(sites.data.flatMap(l => roomIdsOf(l.floors)))
  const { error } = await supabase.from('clients').delete().eq('id', clientId)
  if (error) throw error
}

export async function addLocation(teamId, clientId, details, id) {
  const { data, error } = await supabase
    .from('locations')
    .insert({
      ...(id ? { id } : {}),
      team_id: teamId,
      client_id: clientId,
      ...locationToRow(details),
    })
    .select('*, floors(*, rooms(*))')
    .single()
  if (isDuplicate(error)) {
    if (id) {
      const { data: mine } = await supabase
        .from('locations')
        .select('*, floors(*, rooms(*))')
        .eq('id', id)
        .maybeSingle()
      if (mine) return locationFromRow(mine)
    }
    throw coded('That address and suburb already exist for this client.', '23505')
  }
  if (error) throw await whenParentGone(error, [['clients', clientId]])
  return locationFromRow(data)
}

export async function updateLocation(locationId, details) {
  const { error } = await supabase
    .from('locations')
    .update(locationToRow(details))
    .eq('id', locationId)
  if (isDuplicate(error)) throw coded('That address and suburb already exist for this client.', '23505')
  if (error) throw error
}

export async function deleteLocation(locationId) {
  const floors = await supabase.from('floors').select('rooms(id)').eq('location_id', locationId)
  if (floors.error) throw floors.error
  await removeRoomPhotoFiles(roomIdsOf(floors.data))
  const { error } = await supabase.from('locations').delete().eq('id', locationId)
  if (error) throw error
}

export async function addFloor(teamId, locationId, floor, position) {
  const { data, error } = await supabase
    .from('floors')
    .insert(floorToRow(floor, locationId, teamId, position))
    .select('*, rooms(*)')
    .single()
  // Its id is the only unique thing about a floor, so this is an insert that
  // already landed.
  if (isDuplicate(error)) return floor
  if (error) throw await whenParentGone(error, [['locations', locationId]])
  return floorFromRow(data)
}

export async function updateFloor(floorId, patch) {
  const row = {}
  if ('label' in patch) row.label = patch.label ?? ''
  if ('position' in patch) row.position = patch.position ?? 0
  const { error } = await supabase.from('floors').update(row).eq('id', floorId)
  if (error) throw error
}

export async function deleteFloor(floorId) {
  const rooms = await supabase.from('rooms').select('id').eq('floor_id', floorId)
  if (rooms.error) throw rooms.error
  await removeRoomPhotoFiles(rooms.data.map(r => r.id))
  const { error } = await supabase.from('floors').delete().eq('id', floorId)
  if (error) throw error
}

export async function addRoom(teamId, floorId, room, position) {
  const { data, error } = await supabase
    .from('rooms')
    .insert(roomToRow(room, floorId, teamId, position))
    .select()
    .single()
  // As for a floor: only its id is unique.
  if (isDuplicate(error)) return room
  if (error) throw await whenParentGone(error, [['floors', floorId]])
  return roomFromRow(data)
}

export async function updateRoom(roomId, patch) {
  const row = {}
  if ('name' in patch) row.name = patch.name ?? ''
  if ('planNumber' in patch) row.plan_number = patch.planNumber ?? ''
  if ('roomType' in patch) row.room_type = patch.roomType ?? ''
  if ('position' in patch) row.position = patch.position ?? 0
  const { error } = await supabase.from('rooms').update(row).eq('id', roomId)
  if (error) throw error
}

// A room's photos go with it: the files here, their records by the foreign key.
export async function deleteRoom(roomId) {
  await removeRoomPhotoFiles([roomId])
  const { error } = await supabase.from('rooms').delete().eq('id', roomId)
  if (error) throw error
}

/**
 * Replaces a location's floor plan wholesale — the shape FloorsEditor produces.
 *
 * Deletes what disappeared, updates what stayed and inserts what is new, rather
 * than deleting every floor and re-adding: `rooms.id` is what visit_rooms points
 * at, and recreating a room would orphan every result recorded against it.
 * Floors and rooms already pruned by clientStore.pruneFloors are expected here.
 */
export async function saveFloorPlan(teamId, locationId, floors) {
  const before = await supabase
    .from('floors')
    .select('id, rooms(id)')
    .eq('location_id', locationId)
  if (before.error) throw before.error

  const keptFloors = new Set(floors.map(f => f.id).filter(Boolean))
  const goneFloors = before.data.filter(f => !keptFloors.has(f.id)).map(f => f.id)
  if (goneFloors.length) {
    await removeRoomPhotoFiles(roomIdsOf(before.data.filter(f => !keptFloors.has(f.id))))
    const { error } = await supabase.from('floors').delete().in('id', goneFloors)
    if (error) throw error
  }

  const roomsBefore = new Map(before.data.map(f => [f.id, (f.rooms ?? []).map(r => r.id)]))

  for (const [i, floor] of floors.entries()) {
    let floorId = floor.id
    if (floorId && keptFloors.has(floorId) && roomsBefore.has(floorId)) {
      await updateFloor(floorId, { label: floor.label, position: i })
    } else {
      floorId = (await addFloor(teamId, locationId, floor, i)).id
    }

    const kept = new Set((floor.rooms ?? []).map(r => r.id).filter(Boolean))
    const gone = (roomsBefore.get(floor.id) ?? []).filter(id => !kept.has(id))
    if (gone.length) {
      await removeRoomPhotoFiles(gone)
      const { error } = await supabase.from('rooms').delete().in('id', gone)
      if (error) throw error
    }

    for (const [j, room] of (floor.rooms ?? []).entries()) {
      const known = (roomsBefore.get(floor.id) ?? []).includes(room.id)
      if (known) await updateRoom(room.id, { ...room, position: j })
      else await addRoom(teamId, floorId, room, j)
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Equipment
// ─────────────────────────────────────────────────────────────────────────────
//
// The items at a site, such as smoke alarms and RCDs, each optionally pinned to a
// room. Removed, never deleted, so a past report still names the alarm it tested.

const assetFromRow = r => ({
  id: r.id,
  locationId: r.location_id,
  roomId: r.room_id ?? null,
  assetType: r.asset_type,
  label: r.label ?? '',
  make: r.make ?? '',
  model: r.model ?? '',
  serial: r.serial ?? '',
  // The pack's own fields for this type, such as a smoke alarm's power source.
  attributes: r.attributes ?? {},
  installedOn: r.installed_on ?? null,
  expiresOn: r.expires_on ?? null,
  removedAt: r.removed_at ?? null,
  createdAt: r.created_at,
})

// What an edit can change, each with what a blank is stored as. Which site an
// item is at, and when it was added, never change.
const ASSET_COLUMNS = {
  roomId: ['room_id', null],
  assetType: ['asset_type', ''],
  label: ['label', ''],
  make: ['make', ''],
  model: ['model', ''],
  serial: ['serial', ''],
  attributes: ['attributes', {}],
  installedOn: ['installed_on', null],
  expiresOn: ['expires_on', null],
  removedAt: ['removed_at', null],
}

const assetToRow = patch =>
  Object.fromEntries(
    Object.entries(ASSET_COLUMNS)
      .filter(([key]) => key in patch)
      .map(([key, [column, blank]]) => [column, patch[key] ?? blank]),
  )

// Every item in the team, removed ones included, in one round trip.
export async function listAssets(teamId) {
  const { data, error } = await supabase
    .from('assets')
    .select('*')
    .eq('team_id', teamId)
    .order('created_at', { ascending: true })
  if (error) throw error
  return data.map(assetFromRow)
}

/**
 * Adds an item under its own id. Its added date is the device's, so an item added
 * offline during a visit still stood at the site when that visit finished.
 */
export async function addAsset(teamId, locationId, asset) {
  const { data, error } = await supabase
    .from('assets')
    .insert({
      id: asset.id,
      team_id: teamId,
      location_id: locationId,
      ...(asset.createdAt ? { created_at: asset.createdAt } : {}),
      ...assetToRow(asset),
    })
    .select()
    .single()
  // Sent again after its answer was lost: it's already in.
  if (isDuplicate(error)) return asset
  if (error) throw await whenParentGone(error, [['locations', locationId], ['rooms', asset.roomId]])
  return assetFromRow(data)
}

export async function updateAsset(assetId, patch) {
  const { data, error } = await supabase
    .from('assets')
    .update(assetToRow(patch))
    .eq('id', assetId)
    .select('id')
  if (error) throw await whenParentGone(error, [['assets', assetId], ['rooms', patch.roomId]])
  // Gone with its site, deleted on another device.
  if (!data?.length) throw coded('This item has been deleted on another device.', '23503')
}

// ─────────────────────────────────────────────────────────────────────────────
// Signed-in devices (C5)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Your own logins (0010): id, browser details, when each signed in and was last
 * used. Null before 0010 is applied: the Account card then offers only "Sign out
 * all other devices", which needs nothing new.
 */
export async function listMyDevices() {
  const { data, error } = await supabase.rpc('my_devices')
  if (error?.code === 'PGRST202') return null
  if (error) throw error
  return (data ?? []).map(r => ({
    id: r.id,
    userAgent: r.user_agent ?? '',
    signedInAt: r.signed_in_at ?? null,
    lastUsedAt: r.last_used_at ?? null,
  }))
}

/** Ends one of your own logins, so that device can't renew it (0010). */
export async function endDevice(sessionId) {
  const { error } = await supabase.rpc('end_device', { p_session_id: sessionId })
  if (error) throw error
}

/** Ends every login of yours but this one. Built into Supabase: nothing new. */
export async function signOutOtherDevices() {
  const { error } = await supabase.auth.signOut({ scope: 'others' })
  if (error) throw error
}

// ─────────────────────────────────────────────────────────────────────────────
// What's due (C4)
// ─────────────────────────────────────────────────────────────────────────────

const dueFromRow = r => ({
  kind: r.kind, // 'overdue' | 'due' | 'not_done_yet' | 'expiring'
  dueOn: r.due_on ?? null,
  itemId: r.item_id ?? null,
  assetId: r.asset_id ?? null,
  // A workflow's id, or for an expiring item its type.
  obligation: r.obligation,
  label: r.label ?? '',
  lastDoneOn: r.last_done_on ?? null,
  remindersEnabled: r.reminders_enabled ?? null,
  clientId: r.client_id,
  clientName: r.client_name ?? '',
  locationId: r.location_id,
  address: r.address ?? '',
  suburb: r.suburb ?? '',
})

/**
 * The team's checks overdue or due within `withinDays`, the sites on a regular
 * interval not done yet, and items expiring within `expiryMonths`, worked out by
 * the database from its own records (0007).
 */
export async function getDueList(teamId, withinDays = 60, expiryMonths = 3) {
  const { data, error } = await supabase.rpc('due_list', {
    p_team_id: teamId,
    p_within_days: withinDays,
    p_expiry_months: expiryMonths,
  })
  if (error) throw error
  return (data ?? []).map(dueFromRow)
}

/**
 * The team's checks a client said are no longer needed, from the opt-out list
 * itself (0009), not the check's own switch, which a team can make read "on"
 * again. Null before 0009 is applied: the page then shows none.
 */
export async function getDueOptOuts(teamId) {
  const { data, error } = await supabase.rpc('due_opt_outs', { p_team_id: teamId })
  if (error?.code === 'PGRST202') return null
  if (error) throw error
  return (data ?? []).map(r => ({
    itemId: r.item_id,
    locationId: r.location_id,
    obligation: r.obligation,
    optedOutAt: r.opted_out_at,
  }))
}

/**
 * One check's reminders, on or off. The database refuses turning back on a check
 * the client turned off from the email (hint 'opted_out').
 */
export async function setCheckReminders(itemId, enabled) {
  const { data, error } = await supabase
    .from('compliance_items')
    .update({ reminders_enabled: !!enabled })
    .eq('id', itemId)
    .select('id')
  if (error) throw error
  if (!data?.length) throw coded('This check has been removed on another device.', '23503')
}

// ─────────────────────────────────────────────────────────────────────────────
// How often checks are due (C3)
// ─────────────────────────────────────────────────────────────────────────────
//
// Straight to the database, like photos: setting one recalculates the due dates
// of every site it covers, which only the database can do. Owner or admin.

/** The team's chosen intervals: its defaults (clientId null) and each client's own. */
export async function listWorkflowIntervals(teamId) {
  const { data, error } = await supabase
    .from('workflow_intervals')
    .select('workflow_id, client_id, interval_months')
    .eq('team_id', teamId)
  if (error) throw error
  return data.map(r => ({ workflowId: r.workflow_id, clientId: r.client_id ?? null, months: r.interval_months }))
}

/**
 * Sets how often a check is due: the team default (clientId null) or one
 * client's own. Null months removes it: for a client, "use the team default".
 */
export async function setWorkflowInterval(teamId, workflowId, clientId, months) {
  const { error } = await supabase.rpc('set_workflow_interval', {
    p_team_id: teamId,
    p_workflow_id: workflowId,
    p_client_id: clientId ?? null,
    p_months: months ?? null,
  })
  if (error) throw error
}

// ─────────────────────────────────────────────────────────────────────────────
// Photos (Pro)
// ─────────────────────────────────────────────────────────────────────────────
//
// A photo is a record in attachments and a file in the private 'evidence'
// bucket, under the team's own folder. Unlike everything above, photos go
// straight to the database: they need a connection (build plan C2), and the
// device keeps no copy of them.

const EVIDENCE = 'evidence'

const photoFromRow = r => ({ id: r.id, assetId: r.asset_id, path: r.storage_path, takenAt: r.taken_at })

/** An item's photos, newest first. */
export async function listAssetPhotos(teamId, assetId) {
  const { data, error } = await supabase
    .from('attachments')
    .select('id, asset_id, storage_path, taken_at')
    .eq('team_id', teamId)
    .eq('asset_id', assetId)
    .order('taken_at', { ascending: false })
  if (error) throw error
  return data.map(photoFromRow)
}

/** The newest photo of each of these items, as { assetId: photo }, in one request (D1c). */
export async function latestAssetPhotos(teamId, assetIds) {
  if (!assetIds.length) return {}
  const { data, error } = await supabase
    .from('attachments')
    .select('id, asset_id, storage_path, taken_at')
    .eq('team_id', teamId)
    .in('asset_id', assetIds)
    .order('taken_at', { ascending: false })
  if (error) throw error
  const latest = {}
  for (const photo of data.map(photoFromRow)) latest[photo.assetId] ??= photo
  return latest
}

/**
 * Adds a photo of an item, already made small enough (photo.js). The item has
 * to be in the database first.
 *
 * The record goes first, because that is where the plan says no, with the code
 * the upgrade sheet looks for. The bucket's own refusal is a bare 403 that
 * can't be told from any other. A file that then fails to upload takes its
 * record with it, so no record names a file that isn't there.
 */
export async function addAssetPhoto(teamId, assetId, blob) {
  const path = `${teamId}/assets/${assetId}/${crypto.randomUUID()}.jpg`
  const { data, error } = await supabase
    .from('attachments')
    .insert({ team_id: teamId, asset_id: assetId, storage_path: path, caption: 'Label' })
    .select('id, asset_id, storage_path, taken_at')
    .single()
  if (error) throw error
  const { error: failed } = await supabase.storage
    .from(EVIDENCE)
    .upload(path, blob, { contentType: 'image/jpeg', upsert: false })
  if (failed) {
    await supabase.from('attachments').delete().eq('id', data.id)
    throw failed
  }
  return photoFromRow(data)
}

/** A link to look at a photo, good for five minutes: the bucket is private. */
export async function photoUrl(path) {
  const { data, error } = await supabase.storage.from(EVIDENCE).createSignedUrl(path, 300)
  if (error) throw error
  return data.signedUrl
}

/** Links to several photos at once, as { path: link }, good for five minutes. */
export async function photoUrls(paths) {
  if (!paths.length) return {}
  const { data, error } = await supabase.storage.from(EVIDENCE).createSignedUrls(paths, 300)
  if (error) throw error
  return Object.fromEntries(data.filter(d => d.signedUrl && !d.error).map(d => [d.path, d.signedUrl]))
}

// ── Room photos (0022) ───────────────────────────────────────────────────────
//
// Photos kept with a site's room, not with a visit, in two groups (General and
// Issues), each with a description and the date it was added. The database sets
// that date itself, so it can't be backdated. Each photo is two files in the
// team's folder under rooms/<room id>/: a display copy (1600 px) for the screen
// and the PDF, and the best full-quality JPEG that fits the bucket, to download.
// For now only teams M.D. switches on have them; Pro teams too once the limits
// are on (room_photos_allowed()).

export const ROOM_PHOTO_LIMIT = 20 // a group
export const CAPTION_LIMIT = 300
export const PHOTO_GROUPS = [
  { id: 'general', label: 'General' },
  { id: 'issue', label: 'Issues' },
]

/**
 * The database has no attachments.room_id until 0022 is applied. A read of the
 * missing column answers 42703, a write PGRST204: either way, room photos aren't
 * there yet, and the app carries on without them.
 */
export const roomPhotosMissing = error => error?.code === '42703' || error?.code === 'PGRST204'

/**
 * Whether this team has room photos. False before 0022 (no such function), and
 * on any failure: the section simply stays hidden.
 */
export async function roomPhotosAllowed(teamId) {
  try {
    const { data, error } = await supabase.rpc('room_photos_allowed', { p_team_id: teamId })
    return !error && data === true
  } catch {
    return false
  }
}

const ROOM_PHOTO_COLUMNS = 'id, room_id, category, storage_path, original_path, caption, taken_at, created_by'
const roomPhotoFromRow = (r, emails = {}) => ({
  id: r.id,
  roomId: r.room_id,
  category: r.category ?? 'general',
  path: r.storage_path,
  originalPath: r.original_path ?? null,
  caption: r.caption ?? '',
  takenAt: r.taken_at,
  createdBy: r.created_by ?? null,
  uploader: emails[r.created_by] ?? '',
})

/**
 * A room's photos, newest first, each with its group and who added it (their
 * email). Null when the database has no room photos yet (0022 not applied).
 */
export async function listRoomPhotos(teamId, roomId) {
  const [photos, members] = await Promise.all([
    supabase
      .from('attachments')
      .select(ROOM_PHOTO_COLUMNS)
      .eq('team_id', teamId)
      .eq('room_id', roomId)
      .order('taken_at', { ascending: false }),
    // Who added each one. Without it they still show, unnamed.
    supabase.rpc('team_members_list', { p_team_id: teamId }).then(
      r => r,
      () => ({ data: null }),
    ),
  ])
  if (roomPhotosMissing(photos.error)) return null
  if (photos.error) throw photos.error
  const emails = Object.fromEntries((members.data ?? []).map(m => [m.user_id, m.email]))
  return photos.data.map(r => roomPhotoFromRow(r, emails))
}

/**
 * The photos of these rooms, oldest first, as { roomId: [photo] }, in one
 * request: what a report shows (no uploader). Empty when the database has no
 * room photos yet.
 */
export async function roomPhotosOf(teamId, roomIds) {
  if (!roomIds.length) return {}
  const { data, error } = await supabase
    .from('attachments')
    .select(ROOM_PHOTO_COLUMNS)
    .eq('team_id', teamId)
    .in('room_id', roomIds)
    .order('taken_at', { ascending: true })
  if (roomPhotosMissing(error)) return {}
  if (error) throw error
  const byRoom = {}
  for (const photo of data.map(r => roomPhotoFromRow(r))) (byRoom[photo.roomId] ??= []).push(photo)
  return byRoom
}

/**
 * Adds a photo to a room's group: `files.display`, made small (photo.js), and
 * `files.original`, the full-quality JPEG. The room has to be in the database
 * first. As for a label photo: the record first, where the database says no
 * with the code the app looks for, then the files; if either fails to upload,
 * what went up is removed and the record with it.
 */
export async function addRoomPhoto(teamId, roomId, files, category, caption = '') {
  const base = `${teamId}/rooms/${roomId}/${crypto.randomUUID()}`
  const path = `${base}.jpg`
  const originalPath = `${base}-original.jpg`
  const { data, error } = await supabase
    .from('attachments')
    .insert({
      team_id: teamId,
      room_id: roomId,
      category,
      storage_path: path,
      original_path: originalPath,
      caption: String(caption).slice(0, CAPTION_LIMIT),
    })
    .select(ROOM_PHOTO_COLUMNS)
    .single()
  if (error) throw await whenParentGone(error, [['rooms', roomId]])
  const sent = []
  for (const [where, blob] of [[path, files.display], [originalPath, files.original]]) {
    const { error: failed } = await supabase.storage
      .from(EVIDENCE)
      .upload(where, blob, { contentType: 'image/jpeg', upsert: false })
    if (failed) {
      if (sent.length) await supabase.storage.from(EVIDENCE).remove(sent)
      await supabase.from('attachments').delete().eq('id', data.id)
      throw failed
    }
    sent.push(where)
  }
  return roomPhotoFromRow(data)
}

/** A room photo's description, at most 300 characters. */
export async function setRoomPhotoCaption(photoId, caption) {
  const { error } = await supabase
    .from('attachments')
    .update({ caption: String(caption ?? '').slice(0, CAPTION_LIMIT) })
    .eq('id', photoId)
  if (error) throw error
}

/** Moves a room photo to the other group: 'general' or 'issue'. */
export async function setRoomPhotoCategory(photoId, category) {
  const { error } = await supabase.from('attachments').update({ category }).eq('id', photoId)
  if (error) throw error
}

/**
 * A link that downloads a photo's full-quality file, named `filename`, good
 * for five minutes. A photo with no full-quality file gives its display copy.
 */
export async function originalPhotoUrl(photo, filename) {
  const { data, error } = await supabase.storage
    .from(EVIDENCE)
    .createSignedUrl(photo.originalPath ?? photo.path, 300, { download: filename })
  if (error) throw error
  return data.signedUrl
}

/** Deletes a room photo: both its files, then its record, so no record names a file that's gone. */
export async function deleteRoomPhoto(photo) {
  const { error: failed } = await supabase.storage.from(EVIDENCE).remove([photo.path, photo.originalPath].filter(Boolean))
  if (failed) throw failed
  const { error } = await supabase.from('attachments').delete().eq('id', photo.id)
  if (error) throw error
}

const chunks = (list, size) => Array.from({ length: Math.ceil(list.length / size) }, (_, i) => list.slice(i * size, (i + 1) * size))

/**
 * Removes the photo files of rooms about to be deleted. Storage can't follow a
 * foreign key: the records go with the room (0022), so the files go first, or
 * nothing would be left to find them by. Nothing to do before 0022.
 */
async function removeRoomPhotoFiles(roomIds) {
  for (const ids of chunks(roomIds.filter(Boolean), 100)) {
    const { data, error } = await supabase.from('attachments').select('storage_path, original_path').in('room_id', ids)
    if (roomPhotosMissing(error)) return
    if (error) throw error
    const paths = data.flatMap(r => [r.storage_path, r.original_path]).filter(Boolean)
    for (const some of chunks(paths, 100)) {
      const { error: failed } = await supabase.storage.from(EVIDENCE).remove(some)
      if (failed) throw failed
    }
  }
}

const roomIdsOf = floors => (floors ?? []).flatMap(f => (f.rooms ?? []).map(r => r.id))

// ─────────────────────────────────────────────────────────────────────────────
// Sending reports (D2)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Puts a report's PDF in the team's report folder, where it can never be
 * replaced or deleted (0007), and returns its path. A new name each time.
 */
export async function uploadReportPdf(teamId, bytes) {
  const path = `${teamId}/${crypto.randomUUID()}.pdf`
  const { error } = await supabase.storage
    .from('reports')
    .upload(path, new Blob([bytes], { type: 'application/pdf' }), { contentType: 'application/pdf', upsert: false })
  if (error) throw error
  return path
}

const reportLink = token => `${emailRedirectUrl()}#/r/${encodeURIComponent(token)}`

/**
 * Asks the deliver-report function to record a report and email its link.
 * Always returns { id, link, emailed, email, expiresAt }: the page says "emailed
 * to them" or "send them this" from the same shape, and never claims an email
 * that didn't go.
 *
 * A refusal keeps its code and hint, which is how the daily cap ('send_cap') and
 * an unfinished note ('unfinished') are told from anything else. A function
 * that isn't deployed yet, or can't be reached, falls back to `direct`, the
 * database call itself, as invitations do: the report is recorded, the cap and
 * every other rule still hold, and the link is handed over by hand.
 */
async function deliver(body, direct) {
  let data
  let error
  try {
    ;({ data, error } = await supabase.functions.invoke('deliver-report', {
      body: { ...body, appUrl: emailRedirectUrl() },
    }))
  } catch (e) {
    error = e
  }
  if (!error) {
    return { id: data.id, link: data.link, emailed: Boolean(data.emailed), email: data.email, expiresAt: data.expiresAt ?? null }
  }
  const said = await error.context?.json?.().catch(() => null)
  if (said?.error) throw Object.assign(new Error(said.error), { code: said.code, hint: said.hint })
  if (error.context?.status === 404 || /Failed to send|fetch|network/i.test(error.message ?? '')) {
    const row = await direct()
    return { id: row.id, link: reportLink(row.token), emailed: false, email: row.recipient_email, expiresAt: row.link_expires_at }
  }
  throw error
}

/** Records a sent report and emails its link. `title` is only for the email. */
export function sendReportTo({ visitId, email, snapshot, filePath, title }) {
  return deliver({ action: 'send', visitId, email, snapshot, filePath, title }, async () => {
    const { data, error } = await supabase.rpc('send_report', {
      p_visit_id: visitId,
      p_recipient_email: email,
      p_snapshot: snapshot,
      p_file_path: filePath,
    })
    if (error) throw error
    return data
  })
}

/** "Send again": a new link to the same address, and the old one stops working. */
export function resendReport(deliveryId, title) {
  return deliver({ action: 'resend', deliveryId, title }, async () => {
    const { data, error } = await supabase.rpc('resend_report', { p_delivery_id: deliveryId })
    if (error) throw error
    return data
  })
}

/** "Withdraw": until the recipient saves it. Emails nobody. */
export async function withdrawReport(deliveryId) {
  const { error } = await supabase.rpc('revoke_report', { p_delivery_id: deliveryId })
  if (error) throw error
}

/**
 * What a report link shows (D3), to anyone holding it, signed in or not:
 * { status: 'ok' | 'expired' | 'saved', ... }, or null for a link that leads
 * nowhere. Only 'ok' carries the report. Marks the report opened.
 */
export async function previewReport(token) {
  const { data, error } = await supabase.rpc('report_preview', { p_token: token })
  if (error) throw error
  const row = data?.[0]
  if (!row) return null
  return {
    status: row.status,
    workflow: row.workflow,
    provider: row.provider,
    completedOn: row.completed_on,
    outcome: row.outcome,
    site: row.site,
    snapshot: row.snapshot,
    hasFile: Boolean(row.has_file),
    claimed: Boolean(row.claimed),
  }
}

/**
 * A link to a report's PDF, good for five minutes, from its report link's token
 * (D3b). Needs no login: the report-file function gives one only while the link
 * works. A refusal comes back with the function's own words and its `status`
 * ('saved', 'expired', 'invalid', 'no-file').
 */
export async function reportFileUrl(token) {
  const { data, error } = await supabase.functions.invoke('report-file', { body: { token } })
  if (error) {
    const said = await error.context?.json?.().catch(() => null)
    if (said?.error) throw Object.assign(new Error(said.error), { status: said.status ?? null })
    // The request never got an answer: no signal, most likely.
    if (error.name === 'FunctionsFetchError' || error.name === 'FunctionsRelayError') {
      throw Object.assign(new Error(error.message), { network: true })
    }
    throw error
  }
  return data.url
}

// ── Saving a report to an account (D3c) ──────────────────────────────────────

/** The person's landlord and agency accounts, which are what a report is saved to. */
export async function receivingTeams() {
  const { data, error } = await supabase
    .from('teams')
    .select('id, name, account_type')
    .in('account_type', ['landlord', 'agency'])
    .order('name', { ascending: true })
  if (error) throw error
  return data.map(t => ({ id: t.id, name: t.name, accountType: t.account_type }))
}

/**
 * A report link's delivery, if the person signed in is in the team that sent it
 * (0013: only the sender reads the row itself; the account it was saved to reads
 * receivedByToken). Null for anyone else, and for a link that leads nowhere.
 */
export async function deliveryByToken(token) {
  const { data, error } = await supabase
    .from('report_deliveries')
    .select('id, provider_team_id, recipient_team_id, recipient_location_id, workflow_id, completed_on, outcome, site, snapshot, file_path')
    .eq('token', token)
    .maybeSingle()
  if (error) throw error
  return data
}

/**
 * A report saved to one of the person's accounts, by its link's token, through
 * received_reports() (0013): what the account reads, without the sender's ids.
 * Null when it isn't theirs.
 */
export async function receivedByToken(token) {
  const { data, error } = await supabase.rpc('received_reports').eq('token', token).maybeSingle()
  if (error) throw error
  return data
}

/** An account's reports, newest first (D4b), through received_reports(). */
export async function listReceivedReports(teamId) {
  const { data, error } = await supabase
    .rpc('received_reports')
    .eq('recipient_team_id', teamId)
    .order('sent_at', { ascending: false })
  if (error) throw error
  return data ?? []
}

/** What each of the account's properties owes, and when (D4c). Members only, by RLS. */
export async function listComplianceItems(teamId) {
  const { data, error } = await supabase
    .from('compliance_items')
    .select('id, location_id, obligation, label, satisfied_by, interval_months, last_done_on, next_due_on, evidence_path, active')
    .eq('team_id', teamId)
  if (error) throw error
  return data ?? []
}

// ── A landlord's own checks (D4d) ─────────────────────────────────────────────

// What a check entered by hand is called in the database: its own, by name, so
// it can't be taken for a check a report keeps (those are named by workflow).
export const ownObligation = label =>
  `own:${String(label ?? '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'check'}`

/**
 * A check entered by hand at a property: what it is, every how many months, and
 * when it was last done. The database works out when it's next due.
 */
export async function addOwnCheck(teamId, locationId, { label, intervalMonths, lastDoneOn }) {
  const { data, error } = await supabase
    .from('compliance_items')
    .insert({
      team_id: teamId,
      location_id: locationId,
      obligation: ownObligation(label),
      label: String(label).trim(),
      interval_months: intervalMonths,
      last_done_on: lastDoneOn,
    })
    .select('id')
    .single()
  if (isDuplicate(error)) throw coded(`This property already has a check called "${String(label).trim()}".`, '23505')
  if (error) throw error
  return data.id
}

/** A check done again: its next due date moves on from this one. */
export async function recordCheckDone(itemId, lastDoneOn) {
  const { error } = await supabase.from('compliance_items').update({ last_done_on: lastDoneOn }).eq('id', itemId)
  if (error) throw error
}

/** Removes a check entered by hand, and its certificate with it. */
export async function removeOwnCheck(itemId, evidencePath) {
  const { error } = await supabase.from('compliance_items').delete().eq('id', itemId).like('obligation', 'own:%')
  if (error) throw error
  if (evidencePath) await supabase.storage.from(EVIDENCE).remove([evidencePath])
}

/**
 * Keeps a check's certificate, a PDF or a photo, in the account's own folder,
 * on Pro once limits are on (D6). The file goes first, then the check names it;
 * if that fails the file goes again, and a certificate it replaces is removed.
 */
export async function addCertificate(teamId, itemId, file, previous) {
  const ext = file.type === 'application/pdf' ? 'pdf' : file.type === 'image/png' ? 'png' : file.type === 'image/webp' ? 'webp' : 'jpg'
  const path = `${teamId}/checks/${itemId}/${crypto.randomUUID()}.${ext}`
  const { error: failed } = await supabase.storage.from(EVIDENCE).upload(path, file, { contentType: file.type, upsert: false })
  if (failed) throw failed
  const { error } = await supabase.from('compliance_items').update({ evidence_path: path }).eq('id', itemId)
  if (error) {
    await supabase.storage.from(EVIDENCE).remove([path])
    throw error
  }
  if (previous) await supabase.storage.from(EVIDENCE).remove([previous])
  return path
}

/** Stops the site a report came from filing later reports into the account by themselves. */
export async function stopAutoFiling(deliveryId) {
  const { error } = await supabase.rpc('stop_auto_filing', { p_delivery_id: deliveryId })
  if (error) throw error
}

/** A link to a saved report's PDF for its own account, good for five minutes. */
export async function savedReportFileUrl(path) {
  const { data, error } = await supabase.storage.from('reports').createSignedUrl(path, 300)
  if (error) throw error
  return data.signedUrl
}

/** Saves a report into one of the person's landlord or agency accounts. Files it when the address matches. */
export async function claimReport(token, teamId) {
  const { data, error } = await supabase.rpc('claim_report', { p_token: token, p_team_id: teamId })
  if (error) throw error
  return data
}

/** Files a saved report under one of its account's properties. */
export async function fileReport(deliveryId, locationId) {
  const { data, error } = await supabase.rpc('file_report', { p_delivery_id: deliveryId, p_location_id: locationId })
  if (error) throw error
  return data
}

/**
 * A new property from a report's address, under its owner: one of that name
 * already in the account, or a new one (M.D., D3c).
 */
export async function createProperty(teamId, owner, site) {
  const name = String(owner ?? '').trim()
  const clients = await listClients(teamId)
  const client = clients.find(c => c.name.trim().toLowerCase() === name.toLowerCase()) ?? (await createClient(teamId, name))
  return addLocation(teamId, client.id, {
    address: site?.address,
    suburb: site?.suburb,
    city: site?.city,
    state: site?.state,
    postcode: site?.postcode,
  })
}

/** The reports sent from a visit, newest first. */
export async function listSentReports(visitId) {
  const { data, error } = await supabase
    .from('report_deliveries')
    .select('id, recipient_email, sent_at, link_expires_at, opened_at, claimed_at')
    .eq('visit_id', visitId)
    .order('sent_at', { ascending: false })
  if (error) throw error
  return data.map(r => ({
    id: r.id,
    email: r.recipient_email,
    sentAt: r.sent_at,
    expiresAt: r.link_expires_at,
    openedAt: r.opened_at,
    // Saved by the recipient, or filed into their account by itself (0007 sets
    // claimed_at for both): either way it can no longer be withdrawn.
    savedAt: r.claimed_at,
  }))
}

// ─────────────────────────────────────────────────────────────────────────────
// Visits
// ─────────────────────────────────────────────────────────────────────────────

const VISIT_TREE = '*, visit_rooms(*), visit_exports(*)'

export async function listVisits(locationId, kind) {
  let q = supabase.from('visits').select(VISIT_TREE).eq('location_id', locationId)
  if (kind) q = q.eq('kind', kind)
  const { data, error } = await q.order('started_at', { ascending: false })
  if (error) throw error
  return data.map(visitFromRow)
}

// Every visit in the team, with its rooms and exports, in one round trip. The
// cache hydrates the whole tree at once, so asking per location would mean one
// request per site on every sign-in.
export async function listVisitsForTeam(teamId) {
  const { data, error } = await supabase
    .from('visits')
    .select(VISIT_TREE)
    .eq('team_id', teamId)
    .order('started_at', { ascending: false })
  if (error) throw error
  return data.map(visitFromRow)
}

export async function deleteVisitRoom(visitId, roomId) {
  const { error } = await supabase
    .from('visit_rooms')
    .delete()
    .eq('visit_id', visitId)
    .eq('room_id', roomId)
  if (error) throw error
}

export async function getVisit(visitId) {
  const { data, error } = await supabase
    .from('visits')
    .select(VISIT_TREE)
    .eq('id', visitId)
    .single()
  if (error) throw error
  return visitFromRow(data)
}

export async function openVisit(locationId, kind) {
  const { data, error } = await supabase
    .from('visits')
    .select(VISIT_TREE)
    .eq('location_id', locationId)
    .eq('kind', kind)
    .is('completed_at', null)
    .maybeSingle()
  if (error) throw error
  return data ? visitFromRow(data) : null
}

/**
 * Starts a visit, or returns the one already open for this location and kind.
 *
 * The partial unique index makes "only one open visit per kind" true even when
 * two devices ask at the same instant; the loser gets 23505 and is handed the
 * winner's visit, which is what it wanted anyway. A returned id other than the
 * one asked for is how the caller knows it was handed someone else's.
 *
 * 23505 also comes back when this very visit is already in: a save that landed
 * with its answer lost, sent again. So its own id is looked for first.
 *
 * A visit finished before it reached the database goes in finished. It isn't
 * open, so the index has nothing to say about it, and it is an inspection of its
 * own however many others are open at the site.
 */
export async function startVisit(teamId, locationId, kind, technician, userId, id, startedAt, completedAt) {
  const insert = () =>
    supabase
      .from('visits')
      .insert({
        ...(id ? { id } : {}),
        ...(startedAt ? { started_at: startedAt } : {}),
        ...(completedAt ? { completed_at: completedAt } : {}),
        team_id: teamId,
        location_id: locationId,
        kind,
        // Copied, not referenced: changing the default technician later must not
        // rewrite who attended a visit months ago.
        technician: technician ?? '',
        created_by: userId ?? null,
      })
      .select(VISIT_TREE)
      .single()

  const { data, error } = await insert()
  if (!isDuplicate(error)) {
    if (error) throw await whenParentGone(error, [['locations', locationId]])
    return visitFromRow(data)
  }

  if (id) {
    const { data: mine, error: findError } = await supabase
      .from('visits')
      .select(VISIT_TREE)
      .eq('id', id)
      .maybeSingle()
    if (findError) throw findError
    if (mine) return visitFromRow(mine)
  }
  const open = await openVisit(locationId, kind)
  if (open) return open

  // Finished in the moment between, so nothing is in the way any more.
  const retried = await insert()
  if (retried.error) throw await whenParentGone(retried.error, [['locations', locationId]])
  return visitFromRow(retried.data)
}

export async function updateVisit(visitId, patch) {
  const row = {}
  if ('technician' in patch) row.technician = patch.technician ?? ''
  if ('completedAt' in patch) row.completed_at = patch.completedAt
  if ('exportPreference' in patch) row.export_preference = patch.exportPreference ?? null
  if ('siteResults' in patch) row.site_results = patch.siteResults ?? {}
  if ('outcome' in patch) row.outcome = patch.outcome ?? null
  if ('signoff' in patch) row.signoff = patch.signoff ?? null
  const { data, error } = await supabase
    .from('visits')
    .update(row)
    .eq('id', visitId)
    .select('id, completed_at')
  if (error) throw error
  // Every member can write a visit, so no row back means it isn't there any more:
  // deleted on another device, while this one held changes to it.
  if (!data?.length) throw coded('This visit has been deleted on another device.', 'VISIT_GONE')
  // A reopened visit finished again keeps the date it was first finished (0006),
  // whatever this device sent.
  return { completedAt: data[0].completed_at }
}

/** A visit's whole-site step as the database holds it now, or null if the visit has gone. */
export async function getVisitSite(visitId) {
  const { data, error } = await supabase
    .from('visits')
    .select('site_results')
    .eq('id', visitId)
    .maybeSingle()
  if (error) throw error
  return data ? (data.site_results ?? {}) : null
}

export const completeVisit = visitId =>
  updateVisit(visitId, { completedAt: new Date().toISOString() })

export async function deleteVisit(visitId) {
  const { error } = await supabase.from('visits').delete().eq('id', visitId)
  if (error) throw error
}

/**
 * Writes one room's results within a visit.
 *
 * Upsert on (visit_id, room_id) so the first edit creates the row and every
 * later one updates it — the caller never has to know which case it is, and two
 * rapid saves cannot race into two rows.
 */
export async function saveVisitRoom(teamId, visitId, roomId, entry) {
  const { data, error } = await supabase
    .from('visit_rooms')
    .upsert(
      { team_id: teamId, visit_id: visitId, room_id: roomId, ...visitRoomToRow(entry) },
      { onConflict: 'visit_id,room_id' },
    )
    .select()
    .single()
  // The visit first: if that has gone, so has everything in it.
  if (error) throw await whenParentGone(error, [['visits', visitId], ['rooms', roomId]])
  return visitRoomFromRow(data)
}

// Without its test list, which only matters if there is something to merge.
const ROOM_ANSWERS = 'results, readings, troubleshooting, sections_enabled, comments, status, fails, updated_at'

/** One room as the database holds it now, or null if it holds no such row. */
export async function getVisitRoom(visitId, roomId, { withTemplate = false } = {}) {
  const { data, error } = await supabase
    .from('visit_rooms')
    .select(withTemplate ? '*' : ROOM_ANSWERS)
    .eq('visit_id', visitId)
    .eq('room_id', roomId)
    .maybeSingle()
  if (error) throw error
  return data ? visitRoomFromRow(data) : null
}

export async function visitExists(visitId) {
  const { data, error } = await supabase.from('visits').select('id').eq('id', visitId).maybeSingle()
  if (error) throw error
  return !!data
}

/**
 * A room's answers when the room itself has been deleted from the floor plan, on
 * another device, while this one was recording into it. It goes in with no room,
 * under its copied labels: the state a deleted room's results are left in anyway.
 */
export async function saveRoomlessVisitRoom(teamId, visitId, entry) {
  const { error } = await supabase
    .from('visit_rooms')
    .insert({ team_id: teamId, visit_id: visitId, room_id: null, ...visitRoomToRow(entry) })
  if (error) throw await whenParentGone(error, [['visits', visitId]])
}

// No row to delete is fine: another device got there first.
export async function deleteExport(visitId, revision) {
  const { error } = await supabase
    .from('visit_exports')
    .delete()
    .eq('visit_id', visitId)
    .eq('revision', revision)
  if (error) throw error
}

export async function recordExport(teamId, visitId, revision, filename, userId) {
  const { data, error } = await supabase
    .from('visit_exports')
    .upsert(
      {
        team_id: teamId,
        visit_id: visitId,
        revision,
        filename: filename ?? '',
        exported_by: userId ?? null,
      },
      { onConflict: 'visit_id,revision' },
    )
    .select()
    .single()
  if (error) throw await whenParentGone(error, [['visits', visitId]])
  return {
    id: data.id,
    revision: data.revision,
    filename: data.filename ?? '',
    createdAt: data.exported_at,
  }
}
