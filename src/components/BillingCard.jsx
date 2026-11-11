import { useEffect, useState, useSyncExternalStore } from 'react'
import Notice from './Notice.jsx'
import { useCanManage, useEntitlements, useTeam } from '../context/team.js'
import { getPrices, listMembers, setMemberSeat, wantedAddons } from '../lib/api.js'
import { offeredPacks } from '../data/packs/index.js'
import {
  entitledTeam,
  isProvider,
  priceText,
  refreshEntitlements,
  startUpgrade,
  subscribeEntitlements,
} from '../lib/entitlements.js'

const ACTION =
  'bg-navy min-h-[44px] rounded-lg px-4 text-[13.5px] font-semibold text-white hover:bg-[#24486e] disabled:cursor-not-allowed disabled:opacity-55'
const QUIET =
  'border-hair text-navy min-h-[40px] rounded-lg border bg-white px-3 text-[13px] font-semibold hover:bg-slate-50 disabled:opacity-55'

/**
 * The team's plan, and paying for it (build plan E1d). Owners and admins only
 * (D9): Pro by the seat, the packs it can add, and "Manage billing" for the card,
 * seats, invoices and cancelling, in Stripe's own pages. Prices come from Stripe,
 * through the billing function, so they're written in one place.
 */
export default function BillingCard() {
  const entitlements = useEntitlements()
  const canManage = useCanManage()
  const teamId = useSyncExternalStore(subscribeEntitlements, entitledTeam)
  const [prices, setPrices] = useState(undefined) // undefined while asking, null if not on sale
  const [wanted, setWanted] = useState([])
  const [seats, setSeats] = useState(null)
  const [busy, setBusy] = useState(null)
  const [note, setNote] = useState('')

  useEffect(() => {
    if (!teamId || !canManage) return undefined
    let alive = true
    getPrices()
      .then(p => alive && setPrices(p?.pro ? p : null))
      .catch(() => alive && setPrices(null))
    wantedAddons(teamId)
      .then(w => alive && setWanted(w))
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [teamId, canManage])

  if (!teamId || !canManage || !entitlements) return null

  const isPro = entitlements.isPro
  const shownSeats = seats ?? Math.max(entitlements.seatsUsed ?? 1, 1)
  const packs = isProvider(entitlements)
    ? offeredPacks().filter(p => !entitlements.packs.includes(p.id))
    : []
  const pro = priceText(prices?.pro)

  const go = async (key, intent) => {
    setBusy(key)
    setNote('')
    const { outcome, message } = await startUpgrade(intent)
    if (outcome === 'redirect') return
    setBusy(null)
    if (outcome === 'not-yet') setNote('Paying for Pro isn’t open yet.')
    else if (outcome === 'refused') setNote(message)
  }

  return (
    <section className="border-hair rounded-xl border bg-white p-6" aria-label="Plan and billing">
      <h2 className="text-[19px] font-bold tracking-[-.01em]">Plan and billing</h2>
      <p className="text-ink-soft mt-1 text-[14px]">
        {isPro
          ? `Pro${entitlements.seatLimit ? `, ${entitlements.seatLimit} ${entitlements.seatLimit === 1 ? 'seat' : 'seats'}` : ''}.`
          : 'Free: one person and one inspection a month.'}
      </p>

      {!isPro && (
        <div className="mt-4 flex flex-wrap items-end gap-3">
          <label className="block">
            <span className="text-ink-soft mb-1 block text-[12.5px] font-semibold">Seats</span>
            <input
              type="number"
              min="1"
              max="200"
              value={shownSeats}
              onChange={e => setSeats(Math.max(1, Math.min(200, Number(e.target.value) || 1)))}
              aria-label="Seats"
              className="border-hair text-ink focus:border-navy w-24 rounded-lg border bg-white px-3 py-2 text-[14px] outline-none"
            />
          </label>
          <button
            type="button"
            disabled={busy !== null}
            onClick={() => go('pro', { kind: 'pro', seats: shownSeats })}
            className={ACTION}
          >
            {busy === 'pro' ? 'Opening…' : 'Upgrade to Pro'}
          </button>
          {pro && (
            <p className="text-ink-soft w-full text-[13px]">
              {pro} a seat a month
              {shownSeats > 1 &&
                ` · ${priceText(prices.pro * shownSeats)} a month for ${shownSeats} seats`}
              . Unlimited inspections, photos, your logo on reports and re-check reminders.
            </p>
          )}
        </div>
      )}

      {isPro && entitlements.seatLimit !== null && entitlements.seatLimit !== undefined && (
        <Seats entitlements={entitlements} teamId={teamId} price={prices?.pro} busy={busy} setBusy={setBusy} />
      )}

      {isPro && (
        <div className="mt-4">
          <button
            type="button"
            disabled={busy !== null}
            onClick={() => go('manage', { kind: 'manage' })}
            className={ACTION}
          >
            {busy === 'manage' ? 'Opening…' : 'Manage billing'}
          </button>
          <p className="text-ink-soft mt-2 text-[13px]">
            Change the card, see invoices, or cancel.
          </p>
        </div>
      )}

      {packs.length > 0 && (
        <div className="mt-5">
          <p className="text-ink text-[14px] font-semibold">Add a pack</p>
          <p className="text-ink-soft mt-0.5 text-[13px]">
            {isPro
              ? 'Each pack adds its checks to this team.'
              : 'Packs come with Pro: adding one upgrades the team too.'}
          </p>
          <ul className="m-0 mt-2 list-none space-y-2 p-0">
            {packs.map(pack => (
              <li
                key={pack.id}
                className="border-hair flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2"
              >
                <span className="min-w-0">
                  <span className="text-ink block text-[13.5px] font-semibold">{pack.label}</span>
                  <span className="text-ink-soft block text-[12.5px]">
                    {[
                      priceText(prices?.packs?.[pack.id]) &&
                        `${priceText(prices.packs[pack.id])} a month`,
                      wanted.includes(pack.id) && 'Picked when the team was made',
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  </span>
                </span>
                <button
                  type="button"
                  disabled={busy !== null}
                  onClick={() => go(pack.id, { kind: 'pack', packId: pack.id, seats: shownSeats })}
                  aria-label={`Add ${pack.label}`}
                  className={QUIET}
                >
                  {busy === pack.id ? 'Opening…' : 'Add'}
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}

      {prices === null && (
        <p className="text-ink-soft mt-4 text-[13px]">Paying for Pro isn’t open yet.</p>
      )}
      {note && (
        <div className="mt-3">
          <Notice blocked title={note} />
        </div>
      )}
    </section>
  )
}

/**
 * The number of Pro seats, changed here rather than in Stripe's portal (E6d, E6f;
 * M.D.'s note in 2.7). More is charged at once. Fewer than the people holding seats
 * means some become observers first, and the owner picks who; an admin is told so.
 */
function Seats({ entitlements, teamId, price, busy, setBusy }) {
  const { isOwner } = useTeam()
  const current = entitlements.seatLimit
  const held = entitlements.seatsHeld ?? entitlements.seatsUsed ?? 0
  const [wanted, setWanted] = useState(current)
  const [picking, setPicking] = useState(null) // the seat-holders to pick from, while picking
  const [chosen, setChosen] = useState([])
  const [note, setNote] = useState('')

  useEffect(() => setWanted(current), [current])
  const losing = Math.max(0, held - wanted)

  const change = async () => {
    setBusy('seats')
    setNote('')
    const { outcome, message } = await startUpgrade({ kind: 'seats', seats: wanted })
    setBusy(null)
    if (outcome === 'not-yet') setNote('Changing seats isn’t open yet.')
    else if (outcome === 'refused') setNote(message)
  }

  const ask = async () => {
    setNote('')
    if (losing === 0) return change()
    if (!isOwner) {
      setNote(`${held} people hold seats. The owner takes seats away first, then the number can come down.`)
      return
    }
    try {
      const people = await listMembers(teamId)
      setPicking(people.filter(p => p.hasSeat !== false))
      setChosen([])
    } catch (e) {
      setNote(e.message)
    }
  }

  const confirm = async () => {
    setBusy('seats')
    setNote('')
    try {
      for (const userId of chosen) await setMemberSeat(teamId, userId, false)
      await refreshEntitlements()
    } catch (e) {
      setBusy(null)
      setNote(e.message)
      return
    }
    setPicking(null)
    await change()
  }

  return (
    <div className="mt-4" role="group" aria-label="Seats">
      <p className="text-ink text-[14px] font-semibold">Seats</p>
      <p className="text-ink-soft mt-0.5 text-[13px]">
        {`${held} of ${current} held. Adding one is charged now for the rest of the month; one taken off is credited on the next invoice.`}
      </p>
      <div className="mt-2 flex flex-wrap items-end gap-3">
        <input
          type="number"
          min="1"
          max="200"
          value={wanted}
          onChange={e => {
            setPicking(null)
            setWanted(Math.max(1, Math.min(200, Number(e.target.value) || 1)))
          }}
          aria-label="Number of seats"
          className="border-hair text-ink focus:border-navy w-24 rounded-lg border bg-white px-3 py-2 text-[14px] outline-none"
        />
        <button type="button" disabled={busy !== null || wanted === current} onClick={ask} className={QUIET}>
          {busy === 'seats' ? 'Changing…' : 'Change seats'}
        </button>
        {price && wanted > current && (
          <span className="text-ink-soft text-[13px]">{`${priceText(price * wanted)} a month from now on`}</span>
        )}
      </div>

      {picking && (
        <div className="border-hair mt-3 rounded-lg border p-3">
          <p className="text-[13.5px] font-semibold">
            {`Choose ${losing === 1 ? 'who becomes an observer' : `the ${losing} who become observers`}`}
          </p>
          <p className="text-ink-soft mt-0.5 text-[12.5px]">
            They stay in the team and see its work, but change nothing until they’re given a seat again.
          </p>
          <ul className="m-0 mt-2 list-none space-y-1 p-0">
            {picking.map(p => (
              <li key={p.userId}>
                <label className="flex items-center gap-2 text-[13.5px]">
                  <input
                    type="checkbox"
                    checked={chosen.includes(p.userId)}
                    onChange={e =>
                      setChosen(list => (e.target.checked ? [...list, p.userId] : list.filter(id => id !== p.userId)))
                    }
                  />
                  {p.email}
                </label>
              </li>
            ))}
          </ul>
          <div className="mt-3 flex flex-wrap gap-2">
            <button
              type="button"
              disabled={busy !== null || chosen.length !== losing}
              onClick={confirm}
              className={ACTION}
            >
              {`Make ${losing === 1 ? 'them an observer' : 'them observers'} and change to ${wanted}`}
            </button>
            <button type="button" onClick={() => setPicking(null)} className={QUIET}>
              Cancel
            </button>
          </div>
        </div>
      )}

      {note && (
        <div className="mt-3">
          <Notice blocked title={note} />
        </div>
      )}
    </div>
  )
}
