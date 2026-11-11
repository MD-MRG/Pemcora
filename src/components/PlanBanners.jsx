import { useEffect, useState, useSyncExternalStore } from 'react'
import { Link } from 'react-router-dom'
import Notice from './Notice.jsx'
import { useCanManage, useEntitlements } from '../context/team.js'
import { subscribe, saveStatus } from '../lib/cache.js'
import { listClients } from '../lib/clientStore.js'
import {
  dismissUpgradeConfirmation,
  entitledTeam,
  handleBillingReturn,
  planBanners,
  startUpgrade,
  subscribeEntitlements,
  upgradeConfirmation,
} from '../lib/entitlements.js'
import { openWork } from '../lib/home.js'

// Above every page, because a card that won't pay or a plan that's ending matters to
// whichever page someone is on (build plan 2.6). Everyone sees them; on a declined
// card, owners and admins also get "Update the card", which opens Stripe's customer
// portal (E4b, D9).
//
// Also where coming back from Stripe is noticed (E1d): Checkout returns to the app with
// ?billing=done or ?billing=cancelled, and that's dealt with once the team's plan is
// open, whichever page the app opened on.
let returnSeen = false

export default function PlanBanners() {
  const teamId = useSyncExternalStore(subscribeEntitlements, entitledTeam)
  useEffect(() => {
    if (!teamId || returnSeen) return
    returnSeen = true
    handleBillingReturn()
  }, [teamId])

  const banners = planBanners(useEntitlements())
  const confirmation = useSyncExternalStore(subscribeEntitlements, upgradeConfirmation)
  // Finishing a visit should take it off the list, whichever page that happened on.
  useSyncExternalStore(subscribe, saveStatus)

  if (banners.length === 0 && !confirmation) return null

  return (
    <div className="flex flex-col gap-2 px-4 pt-4 sm:px-6 sm:pt-6">
      {confirmation && (
        <Notice title={confirmation}>
          <button
            type="button"
            onClick={dismissUpgradeConfirmation}
            className="text-navy font-semibold underline-offset-2 hover:underline"
          >
            Dismiss
          </button>
        </Notice>
      )}
      {banners.map(banner =>
        banner.kind === 'cancelling' ? (
          <Cancelling key={banner.kind} title={banner.title} />
        ) : banner.kind === 'past-due' ? (
          <PastDue key={banner.kind} title={banner.title} />
        ) : banner.kind === 'observer' ? (
          <Notice key={banner.kind} title={banner.title} />
        ) : (
          <Notice key={banner.kind} blocked title={banner.title} />
        ),
      )}
    </div>
  )
}

// The card is changed in Stripe's customer portal, as from "Manage billing". Only
// owners and admins can open it (the billing function checks too); everyone else is
// told who can.
function PastDue({ title }) {
  const canManage = useCanManage()
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState('')

  const update = async () => {
    setBusy(true)
    setNote('')
    const { outcome, message } = await startUpgrade({ kind: 'manage' })
    if (outcome === 'redirect') return
    setBusy(false)
    setNote(outcome === 'not-yet' ? 'Updating the card isn’t open yet.' : (message ?? ''))
  }

  return (
    <Notice blocked title={title}>
      {canManage ? (
        <div className="flex flex-wrap items-center gap-3">
          <button
            type="button"
            disabled={busy}
            onClick={update}
            className="bg-navy min-h-[40px] rounded-lg px-4 text-[13px] font-semibold text-white hover:bg-[#24486e] disabled:cursor-not-allowed disabled:opacity-55"
          >
            {busy ? 'Opening…' : 'Update the card'}
          </button>
          {note && <span>{note}</span>}
        </div>
      ) : (
        'An owner or admin of the team can update it.'
      )}
    </Notice>
  )
}

function Cancelling({ title }) {
  const open = openWork(listClients())
  if (open.length === 0) return <Notice title={title} />
  return (
    <Notice title={`${title} Finish these open visits before then:`}>
      <ul className="m-0 list-none space-y-1 p-0">
        {open.map(row => (
          <li key={row.key}>
            <Link
              to={row.path}
              state={{ clientId: row.clientId, locationId: row.locationId }}
              className="text-navy font-semibold underline-offset-2 hover:underline"
            >
              {row.clientName}
              {row.where && ` · ${row.where}`}
            </Link>{' '}
            ({row.kindLabel})
          </li>
        ))}
      </ul>
    </Notice>
  )
}
