/**
 * From a Stripe event, and the subscription read fresh from Stripe, to the
 * arguments of apply_billing() (migration 0015). Build plan E1b; the contract is
 * in docs/editions/stripe.md and the E1a hand-over.
 *
 * Pure, so tests/stripe-webhook.mjs runs it in Node.
 *
 * Why read the subscription fresh: an event's own copy is a snapshot from when
 * it was made, and events arrive late and out of order. apply_billing() ignores
 * an event older than the last one applied, and whichever events it does apply
 * then carry the subscription as it is now.
 *
 * Stripe moved fields between API versions, so both shapes are read:
 *   - an invoice's subscription: `invoice.subscription` (before 2025-03-31), or
 *     `invoice.parent.subscription_details.subscription` (from then on);
 *   - the paid period's end: `subscription.current_period_end` (before), or each
 *     item's `current_period_end` (from then on).
 */

// The events the webhook listens to (stripe.md). Any other is answered OK and left.
export const HANDLED = new Set([
  'checkout.session.completed',
  'customer.subscription.created',
  'customer.subscription.updated',
  'customer.subscription.deleted',
  'invoice.payment_failed',
  'invoice.paid',
])

// Prices are found by their lookup keys, the same in test and live mode.
export const PRO_SEAT_KEY = 'pro_seat_monthly'
const PACK_KEY = /^pack_([a-z0-9_]+)_monthly$/

const idOf = v => (typeof v === 'string' ? v : v && typeof v === 'object' && typeof v.id === 'string' ? v.id : null)
const isoFrom = seconds => (Number.isFinite(seconds) && seconds > 0 ? new Date(seconds * 1000).toISOString() : null)

/**
 * The subscription an event is about, or null when it's about none (a one-off
 * payment, an invoice not from a subscription): those are answered OK and left.
 */
export function subscriptionIdOf(event) {
  const o = event?.data?.object ?? {}
  switch (event?.type) {
    case 'checkout.session.completed':
      return o.mode === 'subscription' ? idOf(o.subscription) : null
    case 'customer.subscription.created':
    case 'customer.subscription.updated':
    case 'customer.subscription.deleted':
      return idOf(o.id)
    case 'invoice.payment_failed':
    case 'invoice.paid':
      return idOf(o.subscription) ?? idOf(o.parent?.subscription_details?.subscription)
    default:
      return null
  }
}

/** What a subscription's items say: Pro seats, and the add-on packs it pays for. */
export function readItems(subscription) {
  let seats = null
  const packs = []
  let periodEnd = null
  for (const item of subscription?.items?.data ?? []) {
    const key = item?.price?.lookup_key ?? ''
    if (key === PRO_SEAT_KEY) seats = (seats ?? 0) + (Number.isInteger(item.quantity) ? item.quantity : 1)
    const pack = PACK_KEY.exec(key)
    if (pack && !packs.includes(pack[1])) packs.push(pack[1])
    if (Number.isFinite(item?.current_period_end)) periodEnd = Math.max(periodEnd ?? 0, item.current_period_end)
  }
  return { seats, packs: packs.sort(), periodEnd }
}

/**
 * The team a subscription belongs to: put there by `billing` (E1c) when it made
 * the Checkout, as metadata, on the subscription and on the session.
 *
 * Never Checkout's client_reference_id (E6c review, L3): a Stripe Payment Link
 * or pricing table takes it from its own URL, so anyone could pay and attach a
 * subscription to any team. Only metadata, which only our server sets, counts.
 */
export function teamIdOf(event, subscription) {
  const fromSub = subscription?.metadata?.team_id
  if (fromSub) return fromSub
  const o = event?.data?.object ?? {}
  if (event?.type === 'checkout.session.completed') return o.metadata?.team_id || null
  return null
}

/**
 * Paused in Stripe (E6d, M.D.'s note in 2.6): pause_collection set, which
 * leaves the status 'active', or Stripe's own 'paused' status. apply_billing()
 * keeps Pro until the end of the period it was paused in.
 */
export const isPaused = subscription =>
  Boolean(subscription?.pause_collection) || subscription?.status === 'paused'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** apply_billing()'s arguments, named as its parameters. */
export function billingArgs(event, subscription) {
  const { seats, packs, periodEnd } = readItems(subscription)
  const periodEndSeconds = periodEnd ?? subscription?.current_period_end ?? null
  const team = teamIdOf(event, subscription)
  return {
    p_event_id: event.id,
    p_event_type: event.type,
    p_event_created: isoFrom(event.created),
    // A team id that isn't one goes as none: apply_billing() keeps it as unknown_team.
    p_team_id: team && UUID.test(team) ? team.toLowerCase() : null,
    p_customer_id: idOf(subscription?.customer),
    p_subscription_id: idOf(subscription?.id),
    p_status: subscription?.status ?? null,
    p_seats: seats,
    p_current_period_end: isoFrom(periodEndSeconds),
    // Set to cancel: at its own date, or at the end of the paid month.
    p_cancel_at: isoFrom(subscription?.cancel_at) ?? (subscription?.cancel_at_period_end ? isoFrom(periodEndSeconds) : null),
    // A declined payment: from when it was declined. apply_billing() keeps the
    // earliest, and clears it once the status isn't past_due.
    p_past_due_since: event.type === 'invoice.payment_failed' ? isoFrom(event.created) : null,
    p_addon_packs: packs,
    p_paused: isPaused(subscription),
  }
}
