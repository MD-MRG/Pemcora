import { useEffect, useState, useSyncExternalStore } from 'react'
import Notice from './Notice.jsx'
import { useCanManage, useEntitlements } from '../context/team.js'
import { getPrices, wantedAddons } from '../lib/api.js'
import { offeredPacks } from '../data/packs/index.js'
import {
  entitledTeam,
  isProvider,
  priceText,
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
            Change the card or the number of seats, see invoices, or cancel.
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
