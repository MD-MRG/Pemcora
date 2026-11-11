import { useCallback, useEffect, useState } from 'react'
import { useAuth } from '../context/auth.js'
import { useTeam } from '../context/team.js'
import {
  listAllMembers,
  listInvites,
  sendInvite,
  revokeInvite,
  updateTeam,
  setMemberRole,
  setMemberSeat,
  removeMember,
  moveMember,
  deleteAccount,
  getEntitlements,
  getPrices,
  listNotices,
  dismissNotice,
} from '../lib/api.js'
import { Link } from 'react-router-dom'
import { payForAddons, payForPro, priceText, seatSheet } from '../lib/entitlements.js'
import { noticeDate, noticeText } from '../lib/notices.js'
import { classifySaveError } from '../lib/saveErrors.js'
import Field from '../components/Field.jsx'
import Notice from '../components/Notice.jsx'
import ConfirmDialog from '../components/ConfirmDialog.jsx'
import TeamChoices from '../components/TeamChoices.jsx'
import UpgradeSheet from '../components/UpgradeSheet.jsx'
import { IconTrash } from '../components/icons.jsx'

const ROLE_LABEL = { owner: 'Owner', admin: 'Admin', member: 'Member' }

const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`

const daysLeft = iso => {
  const ms = new Date(iso).getTime() - Date.now()
  if (ms <= 0) return 'expired'
  const days = Math.ceil(ms / 86_400_000)
  return days === 1 ? 'expires today' : `expires in ${days} days`
}

function RoleBadge({ role }) {
  const tone =
    role === 'owner'
      ? 'bg-brass/25 text-navy-ink border-brass-lit'
      : role === 'admin'
        ? 'bg-navy/10 text-navy border-navy/20'
        : 'border-hair text-ink-soft'
  return (
    <span className={`rounded-full border px-2 py-0.5 text-[11.5px] font-semibold ${tone}`}>
      {ROLE_LABEL[role] ?? role}
    </span>
  )
}

// A seat does field work; an observer reads only (E6e, M.D.'s note in 2.7).
function SeatBadge({ seat }) {
  return (
    <span
      className={`rounded-full border px-2 py-0.5 text-[11.5px] font-semibold ${seat ? 'border-pass/40 text-pass' : 'border-hair text-ink-soft'}`}
    >
      {seat ? 'Seat' : 'Observer'}
    </span>
  )
}

// ─────────────────────────────────────────────────────────────────────────────
// One team: its details, and the people it is still waiting on
// ─────────────────────────────────────────────────────────────────────────────

function TeamCard({ team, active, onSwitch, onChanged, onProblem }) {
  const [open, setOpen] = useState(false)
  const [name, setName] = useState(team.name)
  const [description, setDescription] = useState(team.description)
  const [invites, setInvites] = useState(null)
  const [email, setEmail] = useState('')
  const [asSeat, setAsSeat] = useState(true) // false: as an observer (E6f, Pro only)
  const [busy, setBusy] = useState(false)
  const [sent, setSent] = useState(null)
  const [copied, setCopied] = useState(false)

  const canEdit = team.role === 'owner' || team.role === 'admin'
  const dirty = name.trim() !== team.name || description.trim() !== team.description

  const loadInvites = useCallback(async () => {
    try {
      setInvites(await listInvites(team.id))
    } catch (e) {
      onProblem(e)
    }
  }, [team.id, onProblem])

  useEffect(() => {
    if (open && invites === null) loadInvites()
  }, [open, invites, loadInvites])

  async function saveDetails() {
    setBusy(true)
    try {
      await updateTeam(team.id, { name: name.trim(), description: description.trim() })
      await onChanged()
    } catch (e) {
      onProblem(e)
    }
    setBusy(false)
  }

  async function invite(e) {
    e.preventDefault()
    setBusy(true)
    setSent(null)
    try {
      setSent(await sendInvite(team.id, email.trim(), { seat: asSeat }))
      setEmail('')
      setCopied(false)
      await loadInvites()
    } catch (e2) {
      onProblem(e2, team)
    }
    setBusy(false)
  }

  async function revoke(id) {
    try {
      await revokeInvite(id)
      await loadInvites()
    } catch (e) {
      onProblem(e)
    }
  }

  return (
    <div className={`border-hair rounded-xl border bg-white ${active ? 'border-navy' : ''}`}>
      <div className="flex flex-wrap items-start justify-between gap-3 p-5">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-[16px] font-bold">{team.name}</h3>
            <RoleBadge role={team.role} />
            {active && (
              <span className="bg-navy rounded-full px-2 py-0.5 text-[11.5px] font-semibold text-white">
                Working here
              </span>
            )}
          </div>
          <p className="text-ink-soft mt-1 text-[13.5px]">
            {team.description || <i>No description</i>}
          </p>
          <p className="text-ink-soft mt-1.5 text-[12.5px]">
            {plural(team.memberCount, 'person', 'people')} ·{' '}
            {plural(team.adminCount, 'admin', 'admins')}
          </p>
        </div>

        <div className="flex shrink-0 gap-2">
          {!active && (
            <button
              type="button"
              onClick={() => onSwitch(team.id)}
              className="border-hair text-ink min-h-[42px] rounded-lg border px-4 text-[13px] font-semibold hover:bg-slate-50"
            >
              Work in this team
            </button>
          )}
          <button
            type="button"
            onClick={() => setOpen(v => !v)}
            aria-expanded={open}
            className="border-hair text-ink min-h-[42px] rounded-lg border px-4 text-[13px] font-semibold hover:bg-slate-50"
          >
            {open ? 'Close' : 'Edit'}
          </button>
        </div>
      </div>

      {open && (
        <div className="border-hair space-y-5 border-t p-5">
          {!canEdit ? (
            <Notice title="You are a member of this team, so its name and invitations are not yours to change." />
          ) : (
            <>
              <div className="grid gap-4 sm:grid-cols-2">
                <Field label="Team name" value={name} onChange={setName} required />
                <Field
                  label="Description"
                  value={description}
                  onChange={setDescription}
                  placeholder="What this team covers"
                />
              </div>
              {dirty && (
                <button
                  type="button"
                  onClick={saveDetails}
                  disabled={busy || !name.trim()}
                  className="bg-navy min-h-[42px] rounded-lg px-5 text-[13px] font-semibold text-white hover:bg-[#24486e] disabled:opacity-55"
                >
                  {busy ? 'Saving…' : 'Save changes'}
                </button>
              )}

              <div className="border-hair border-t pt-5">
                <h4 className="text-[14px] font-bold">Invite someone</h4>
                <p className="text-ink-soft mt-0.5 max-w-[62ch] text-[13px]">
                  They join as a member once they have created an account and confirmed the address.
                  Invitations last a week; after that you send a new one. With a seat they do field
                  work; an observer sees the team's work but changes nothing, and takes no seat
                  (observers come with Pro).
                </p>

                <form onSubmit={invite} className="mt-3 flex flex-wrap items-end gap-2">
                  <label className="block">
                    <span className="text-ink-soft mb-1.5 block text-[12.5px] font-semibold">Joins</span>
                    <select
                      value={asSeat ? 'seat' : 'observer'}
                      onChange={e => setAsSeat(e.target.value === 'seat')}
                      aria-label="Joins with"
                      className="border-hair min-h-[46px] rounded-lg border bg-white px-3 text-[14px]"
                    >
                      <option value="seat">With a seat</option>
                      <option value="observer">As an observer</option>
                    </select>
                  </label>
                  <Field
                    label="Email"
                    type="email"
                    value={email}
                    onChange={setEmail}
                    required
                    placeholder="them@company.com.au"
                    className="min-w-[240px] flex-1"
                  />
                  <button
                    type="submit"
                    disabled={busy || !email.trim()}
                    className="bg-navy min-h-[46px] rounded-lg px-5 text-[13px] font-semibold text-white hover:bg-[#24486e] disabled:opacity-55"
                  >
                    {busy ? 'Working…' : 'Invite'}
                  </button>
                </form>

                {sent && (
                  <div className="mt-3">
                    <Notice
                      title={
                        sent.emailed
                          ? `Invitation emailed to ${sent.email}.`
                          : `Invitation created for ${sent.email}.`
                      }
                    >
                      <p>
                        {sent.emailed
                          ? 'It is good for a week and can be used once. Here is the same link, in case they say it never arrived.'
                          : 'Nothing was emailed — no mail sender is configured. Send them this link yourself; it is good for a week and can be used once.'}
                      </p>
                      <div className="mt-2 flex flex-wrap items-center gap-2">
                        <code className="border-hair min-w-0 flex-1 truncate rounded-md border bg-white px-2 py-1.5 font-mono text-[11.5px]">
                          {sent.link}
                        </code>
                        <button
                          type="button"
                          onClick={() => {
                            navigator.clipboard?.writeText(sent.link)
                            setCopied(true)
                          }}
                          className="border-hair text-ink min-h-[38px] shrink-0 rounded-lg border bg-white px-3 text-[12.5px] font-semibold hover:bg-slate-50"
                        >
                          {copied ? 'Copied' : 'Copy link'}
                        </button>
                      </div>
                    </Notice>
                  </div>
                )}

                {invites?.length > 0 && (
                  <ul className="mt-4 list-none space-y-2 p-0">
                    {invites.map(i => (
                      <li
                        key={i.id}
                        className="border-hair flex items-center justify-between gap-3 rounded-lg border px-3 py-2"
                      >
                        <span className="min-w-0">
                          <b className="block truncate text-[13.5px]">{i.email}</b>
                          <span className="text-ink-soft text-[12px]">
                            {i.seat === false ? 'As an observer · ' : ''}
                            {daysLeft(i.expiresAt)}
                          </span>
                        </span>
                        <button
                          type="button"
                          onClick={() => revoke(i.id)}
                          aria-label={`Revoke the invitation for ${i.email}`}
                          className="text-ink-soft hover:text-fail shrink-0 rounded-lg p-2"
                        >
                          <IconTrash size={18} />
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
                {invites?.length === 0 && (
                  <p className="text-ink-soft mt-3 text-[13px]">No invitations outstanding.</p>
                )}
              </div>
            </>
          )}
        </div>
      )}
    </div>
  )
}

// ─────────────────────────────────────────────────────────────────────────────
// The roster: every account in every team you administer
// ─────────────────────────────────────────────────────────────────────────────

function MemberRow({ member, teams, isOwnerOf, isSelf, onChanged, onProblem }) {
  const [confirming, setConfirming] = useState(null) // 'remove' | 'move' | 'delete'
  const [moveTo, setMoveTo] = useState('')
  const [busy, setBusy] = useState(false)

  // Ownership is not a role you can pick. It moves through transfer_ownership
  // and nothing else, so the owner's row shows a label rather than a control.
  const editable = isOwnerOf && !isSelf && member.role !== 'owner'
  const elsewhere = teams.filter(t => t.id !== member.teamId && t.role === 'owner')

  const run = async (fn, after, intoTeam) => {
    setBusy(true)
    try {
      await fn()
      setConfirming(null)
      await after()
    } catch (e) {
      setConfirming(null)
      onProblem(e, intoTeam)
      setBusy(false)
    }
  }

  return (
    <>
      <tr className="border-hair border-t align-middle">
        <td className="max-w-[1px] truncate px-3 py-3 text-[13.5px]">{member.email}</td>
        <td className="text-ink-soft px-3 py-3 text-[13.5px]">{member.teamName}</td>
        <td className="px-3 py-3">
          {editable ? (
            <select
              value={member.role}
              aria-label={`Role for ${member.email}`}
              onChange={e =>
                run(() => setMemberRole(member.teamId, member.userId, e.target.value), onChanged)
              }
              disabled={busy}
              className="border-hair rounded-lg border bg-white px-2 py-1.5 text-[13px]"
            >
              <option value="admin">Admin</option>
              <option value="member">Member</option>
            </select>
          ) : (
            <RoleBadge role={member.role} />
          )}
        </td>
        <td className="px-3 py-3 whitespace-nowrap">
          <SeatBadge seat={member.hasSeat !== false} />
          {/* The owner's alone, their own seat included (D13: a Free team's one seat can be given away). */}
          {isOwnerOf && (
            <button
              type="button"
              disabled={busy}
              onClick={() =>
                run(
                  () => setMemberSeat(member.teamId, member.userId, member.hasSeat === false),
                  onChanged,
                  teams.find(t => t.id === member.teamId),
                )
              }
              aria-label={`${member.hasSeat === false ? 'Give a seat to' : 'Take the seat from'} ${member.email} in ${member.teamName}`}
              className="border-hair text-ink ml-2 min-h-[34px] rounded-lg border px-2.5 text-[12px] font-semibold hover:bg-slate-50 disabled:opacity-55"
            >
              {member.hasSeat === false ? 'Give a seat' : 'Take the seat'}
            </button>
          )}
        </td>
        <td className="px-3 py-3 text-right whitespace-nowrap">
          {editable && (
            <>
              {elsewhere.length > 0 && (
                <button
                  type="button"
                  onClick={() => {
                    setMoveTo(elsewhere[0].id)
                    setConfirming('move')
                  }}
                  className="border-hair text-ink mr-2 min-h-[38px] rounded-lg border px-3 text-[12.5px] font-semibold hover:bg-slate-50"
                >
                  Move
                </button>
              )}
              <button
                type="button"
                onClick={() => setConfirming('remove')}
                aria-label={`Remove ${member.email} from ${member.teamName}`}
                className="text-ink-soft hover:text-fail rounded-lg p-2 align-middle"
              >
                <IconTrash size={18} />
              </button>
            </>
          )}
        </td>
      </tr>

      {confirming === 'remove' && (
        <tr>
          <td colSpan={5} className="p-0">
            <ConfirmDialog
              title={`Remove ${member.email} from ${member.teamName}?`}
              confirmLabel="Remove"
              cancelLabel="Keep them"
              danger
              onCancel={() => setConfirming(null)}
              onConfirm={() => run(() => removeMember(member.teamId, member.userId), onChanged)}
            >
              <p>
                Their account stays, and so does everything they recorded — clients, visits and
                reports belong to the team, not to the person who entered them. They simply stop
                being able to see this team. Invite them again to undo it.
              </p>
              <p className="mt-3">
                <button
                  type="button"
                  onClick={() => setConfirming('delete')}
                  className="text-fail font-semibold underline-offset-2 hover:underline"
                >
                  Delete their Pemcora account entirely
                </button>{' '}
                — permanent, and not undone by inviting them again.
              </p>
            </ConfirmDialog>
          </td>
        </tr>
      )}

      {confirming === 'delete' && (
        <tr>
          <td colSpan={5} className="p-0">
            <ConfirmDialog
              title={`Delete ${member.email}?`}
              confirmLabel="Delete this account"
              cancelLabel="Cancel"
              danger
              onCancel={() => setConfirming('remove')}
              onConfirm={() => run(() => deleteAccount(member.userId, member.teamId), onChanged)}
            >
              <p>
                Their login is destroyed and cannot be restored. Everything they recorded stays —
                clients, visits and reports belong to {member.teamName} — but their name comes off
                it.
              </p>
              <p className="mt-3">
                This is refused if they are in another team as well. An account is a person, not a
                membership, and throwing them out of somebody else's team is not yours to do —
                remove them from this one instead.
              </p>
            </ConfirmDialog>
          </td>
        </tr>
      )}

      {confirming === 'move' && (
        <tr>
          <td colSpan={5} className="p-0">
            <ConfirmDialog
              title={`Move ${member.email} to another team?`}
              confirmLabel="Move"
              cancelLabel="Cancel"
              onCancel={() => setConfirming(null)}
              onConfirm={() =>
                run(
                  () => moveMember(member.userId, member.teamId, moveTo),
                  onChanged,
                  teams.find(t => t.id === moveTo),
                )
              }
            >
              <label className="block">
                <span className="text-ink-soft mb-1.5 block text-[12.5px] font-semibold">
                  Move to
                </span>
                <select
                  value={moveTo}
                  onChange={e => setMoveTo(e.target.value)}
                  className="border-hair w-full rounded-lg border bg-white px-3 py-2.5 text-[14px]"
                >
                  {elsewhere.map(t => (
                    <option key={t.id} value={t.id}>
                      {t.name}
                    </option>
                  ))}
                </select>
              </label>
              <p className="mt-3">
                They arrive as a member, whatever they are here — admin is granted inside one team
                and does not travel. Their work stays with {member.teamName}, and they lose sight of
                it.
              </p>
            </ConfirmDialog>
          </td>
        </tr>
      )}
    </>
  )
}

// ─────────────────────────────────────────────────────────────────────────────

/**
 * What the database has told the owners and admins (build plan E5c): an
 * invitation cancelled for want of seats, a client turning off reminders,
 * add-ons removed, Pro ending, a payment that didn't go through. Each is emailed
 * to them too (E5b). Shown until dismissed; the database only lets a person see
 * the notices of teams they own or run.
 */
// A notice's link (Settings, Checks due) opens the team being worked in, so it's
// offered on that team's notices only; another team's says which team it is.
function TeamNotices({ teams, activeId, onProblem }) {
  const [notices, setNotices] = useState([])

  useEffect(() => {
    let alive = true
    listNotices()
      .then(list => alive && setNotices(list))
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [])

  if (notices.length === 0) return null
  const names = new Map(teams.map(t => [t.id, t.name]))
  const several = teams.length > 1

  async function dismiss(notice) {
    setNotices(list => list.filter(n => n.id !== notice.id))
    try {
      await dismissNotice(notice.id)
    } catch (e) {
      setNotices(list => [notice, ...list.filter(n => n.id !== notice.id)].sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))))
      onProblem(e)
    }
  }

  return (
    <section className="border-hair rounded-xl border bg-white p-6" aria-label="Notices">
      <h2 className="text-[19px] font-bold tracking-[-.01em]">Notices</h2>
      <p className="text-ink-soft mt-1 max-w-[68ch] text-[14px]">
        For the teams you own or run. Each one is emailed to their owners and admins too.
      </p>
      <ul className="m-0 mt-4 flex list-none flex-col gap-3 p-0">
        {notices.map(n => {
          const said = noticeText(n)
          return (
            <li key={n.id} className="border-hair flex flex-wrap items-start gap-3 rounded-lg border px-4 py-3">
              <div className="min-w-0 flex-1">
                <p className="text-[14px] leading-snug font-semibold">{said.title}</p>
                <p className="text-ink-soft mt-1 text-[12.5px]">
                  {several && `${names.get(n.teamId) ?? 'Another team'} · `}
                  {noticeDate(n.createdAt)}
                  {said.link && n.teamId === activeId && (
                    <>
                      {' · '}
                      <Link to={said.link.to} className="text-navy font-semibold underline-offset-2 hover:underline">
                        {said.link.label}
                      </Link>
                    </>
                  )}
                </p>
              </div>
              <button
                type="button"
                onClick={() => dismiss(n)}
                aria-label={`Dismiss: ${said.title}`}
                className="border-hair text-navy min-h-[36px] rounded-lg border bg-white px-3 text-[13px] font-semibold hover:bg-slate-50"
              >
                Dismiss
              </button>
            </li>
          )
        })}
      </ul>
    </section>
  )
}

export default function Teams() {
  const { session, user } = useAuth()
  const { teams, team, isAdmin, refresh, createOrganisation, setActiveTeam } = useTeam()
  const [members, setMembers] = useState([])
  const [problem, setProblem] = useState('')
  const [newName, setNewName] = useState('')
  const [newDescription, setNewDescription] = useState('')
  const [creating, setCreating] = useState(false)
  const [created, setCreated] = useState(0) // starts the questions again for the next team
  // A second Free team of a kind, refused (D11): the choice, to make it on Pro instead.
  const [oneFree, setOneFree] = useState(null)
  const [sheet, setSheet] = useState(null)
  // Add-ons' prices for a new team, from Stripe (E1d). Null while they aren't on sale.
  const [prices, setPrices] = useState(null)
  useEffect(() => {
    if (!session) return undefined
    let alive = true
    getPrices()
      .then(p => alive && setPrices(p?.pro ? p : null))
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [session])

  // A team with no seat left gets the upgrade sheet, told by the code and never the
  // message. Anything else says what went wrong. `intoTeam` is the team that refused.
  const onProblem = useCallback(async (e, intoTeam) => {
    if (classifySaveError(e) !== 'upgrade') {
      setProblem(e.message)
      return
    }
    const plan = intoTeam ? await getEntitlements(intoTeam.id).catch(() => null) : null
    setSheet(seatSheet(intoTeam?.name, plan, intoTeam?.id ?? null))
  }, [])

  const loadMembers = useCallback(async () => {
    if (!session) return
    try {
      setMembers(await listAllMembers())
    } catch (e) {
      setProblem(e.message)
    }
  }, [session])

  useEffect(() => {
    loadMembers()
  }, [loadMembers])

  const reload = useCallback(async () => {
    await Promise.all([refresh(), loadMembers()])
  }, [refresh, loadMembers])

  // Nothing here exists without an account: teams, roles and invitations are
  // all server-side. Local mode is a single device with its own data.
  if (!session) {
    return (
      <div className="mx-auto max-w-3xl p-6">
        <Notice title="Teams need an account.">
          This build is running on local storage, where the data belongs to this device alone and
          there is nobody to share it with. Sign in to create teams and invite colleagues.
        </Notice>
      </div>
    )
  }

  if (!isAdmin) {
    return (
      <div className="mx-auto max-w-3xl p-6">
        <Notice blocked title="Only an owner or admin can manage teams.">
          You are a member of {team?.name}. Whoever owns it can change that from this page.
        </Notice>
      </div>
    )
  }

  async function create(choice, { forPro = false } = {}) {
    setCreating(true)
    setProblem('')
    setOneFree(null)
    const { data, error } = await createOrganisation({
      name: newName.trim(),
      description: newDescription.trim(),
      ...choice,
      forPro,
    })
    setCreating(false)
    if (error) {
      // One Free team per person per trade (D11, E6h): offer to make this one on Pro.
      if (error.hint === 'one_free_team') setOneFree({ choice, message: error.message })
      else setProblem(error.message)
      return
    }
    setNewName('')
    setNewDescription('')
    setCreated(n => n + 1)
    await loadMembers()
    if (forPro) {
      // Made to be paid for: straight to Checkout, one seat and any add-ons.
      const { outcome, message } = await payForPro(data?.id, choice.addons)
      if (outcome === 'not-yet') setProblem('The team was made, but paying for Pro isn’t open yet. Until it is, it has no free inspection.')
      else if (outcome === 'refused') setProblem(`The team was made, but Checkout didn’t open: ${message}`)
      return
    }
    // Add-ons picked: off to Checkout for Pro and those packs (E1d).
    if (prices) await payForAddons(data?.id, choice.addons)
  }

  return (
    <div className="mx-auto flex max-w-4xl flex-col gap-5 p-6">
      {sheet && <UpgradeSheet sheet={sheet} onClose={() => setSheet(null)} />}

      {problem && (
        <Notice blocked title={problem}>
          <button
            type="button"
            onClick={() => setProblem('')}
            className="text-navy font-semibold underline-offset-2 hover:underline"
          >
            Dismiss
          </button>
        </Notice>
      )}

      <TeamNotices teams={teams} activeId={team?.id} onProblem={e => setProblem(e.message)} />

      <section>
        <h2 className="text-[19px] font-bold tracking-[-.01em]">Your teams</h2>
        <p className="text-ink-soft mt-1 max-w-[68ch] text-[14px]">
          Every client, visit and report belongs to one team. You work in one at a time — switching
          changes what the rest of the app shows you, and nothing else.
        </p>
        <div className="mt-4 flex flex-col gap-3">
          {teams.map(t => (
            <TeamCard
              key={t.id}
              team={t}
              active={t.id === team?.id}
              onSwitch={setActiveTeam}
              onChanged={reload}
              onProblem={onProblem}
            />
          ))}
        </div>
      </section>

      <section className="border-hair rounded-xl border bg-white p-6">
        <h2 className="text-[19px] font-bold tracking-[-.01em]">Create a team</h2>
        <p className="text-ink-soft mt-1 max-w-[62ch] text-[14px]">
          A new team starts empty — its own clients, its own test lists, its own branding. You own
          it, and can invite people to it once it exists. What a team does can't be changed later,
          so someone who does two kinds of work has one team for each.
        </p>
        <div className="mt-4 grid gap-4 sm:grid-cols-2">
          <Field
            label="Team name"
            value={newName}
            onChange={setNewName}
            required
            placeholder="e.g. Merge Tech"
          />
          <Field
            label="Description"
            value={newDescription}
            onChange={setNewDescription}
            placeholder="Optional — what this team covers"
          />
          <div className="max-w-md sm:col-span-2">
            <TeamChoices
              key={created}
              busy={creating}
              prices={prices}
              canConfirm={!!newName.trim()}
              onConfirm={choice => create(choice)}
            />
          </div>
          {oneFree && (
            <div className="sm:col-span-2">
              <Notice blocked title={oneFree.message}>
                <p>
                  A team made on Pro goes straight to Checkout: one seat
                  {prices?.pro ? ` at ${priceText(prices.pro)} a month` : ''}, and any add-ons you picked. Until it’s
                  paid for it has no free inspection.
                </p>
                <div className="mt-3 flex flex-wrap gap-2">
                  <button
                    type="button"
                    disabled={creating || !newName.trim()}
                    onClick={() => create(oneFree.choice, { forPro: true })}
                    className="bg-navy min-h-[42px] rounded-lg px-4 text-[13.5px] font-semibold text-white hover:bg-[#24486e] disabled:opacity-55"
                  >
                    {creating ? 'Making it…' : 'Make it on Pro'}
                  </button>
                  <button
                    type="button"
                    onClick={() => setOneFree(null)}
                    className="border-hair text-navy min-h-[42px] rounded-lg border bg-white px-4 text-[13.5px] font-semibold hover:bg-slate-50"
                  >
                    Not now
                  </button>
                </div>
              </Notice>
            </div>
          )}
        </div>
      </section>

      <section className="border-hair rounded-xl border bg-white p-6">
        <h2 className="text-[19px] font-bold tracking-[-.01em]">Accounts</h2>
        <p className="text-ink-soft mt-1 max-w-[62ch] text-[14px]">
          Everyone in the teams you administer. Role, seats, removal and moving are the owner's
          alone — an admin sees the list but cannot change who is on it. With a seat, someone does
          field work; an observer sees the team's work but changes nothing.
        </p>

        <div className="mt-4 -mx-2 overflow-x-auto">
          <table className="w-full min-w-[560px] border-collapse text-left">
            <thead>
              <tr className="text-ink-soft text-[12.5px] font-semibold">
                <th className="px-3 pb-2">Account</th>
                <th className="px-3 pb-2">Team</th>
                <th className="px-3 pb-2">Role</th>
                <th className="px-3 pb-2">Seat</th>
                <th className="px-3 pb-2" />
              </tr>
            </thead>
            <tbody>
              {members.map(m => (
                <MemberRow
                  key={`${m.teamId}:${m.userId}`}
                  member={m}
                  teams={teams}
                  isOwnerOf={teams.find(t => t.id === m.teamId)?.role === 'owner'}
                  isSelf={m.userId === user?.id}
                  onChanged={reload}
                  onProblem={onProblem}
                />
              ))}
            </tbody>
          </table>
        </div>

        {members.length === 0 && (
          <p className="text-ink-soft mt-3 text-[13px]">
            Nobody but you yet. Invite someone from the team above.
          </p>
        )}
      </section>
    </div>
  )
}
