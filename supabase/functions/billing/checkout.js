/**
 * What the `billing` function decides, before it asks Stripe for anything
 * (build plan E1c, docs/editions/stripe.md). Pure, so tests/billing.mjs runs it
 * in Node and Deno imports it as it is.
 *
 * The rules:
 *   - Pro is bought per seat; an add-on pack is bought per team (D1).
 *   - Add-ons need Pro (D2): a team not on Pro buys packs only together with
 *     Pro seats. A comped team is Pro already, so it can buy a pack on its own.
 *   - A landlord or agency team buys Pro only: it holds no packs.
 *   - A team with a live subscription doesn't start a second one: a pack is
 *     added to the subscription it has, and seats change through the `seats`
 *     action (E6d), not the customer portal.
 *   - A pack the team already holds, as its starter, granted or bought, isn't
 *     sold again.
 *   - No tax: Pemcora isn't registered for GST (M.D., 9 November).
 *
 * From the pre-E6 security review (E6d; M.D.'s notes in 2.6 and 2.7):
 *   - A pack or a seat added later is charged at once, pro rata for the rest of
 *     the month (always_invoice), and only if the payment goes through
 *     (error_if_incomplete): a declined card adds nothing.
 *   - Nothing is added while a payment is overdue, while billing is paused, or
 *     while the team isn't Pro.
 *   - Seats go down only as far as the people holding them (and invited to
 *     them); the owner takes seats away first. A decrease is credited on the
 *     next invoice (Stripe's default).
 */

export const PRO_SEAT_KEY = 'pro_seat_monthly'
export const packKey = id => `pack_${id}_monthly`
export const MAX_SEATS = 200

/** A refusal the app can tell apart by its code. */
const no = (code, error) => ({ error, code })

/**
 * From the request and what the team holds, what to do:
 *   { kind: 'checkout', lines: [{ price, quantity }] }   a new subscription
 *   { kind: 'add', prices: [price id, …] }                 packs on the one it has
 *   { error, code }                                        a refusal
 *
 *   team     { accountType, comped, subscriptionId, isPro, pastDue, paused }
 *            subscriptionId when it has a live one; isPro as team_is_pro() says
 *   held     the team's pack ids, any source
 *   request  { seats, packs }
 *   prices   { lookup key: price id } for the active prices Stripe has
 */
export function decide({ team, held, request, prices }) {
  const seats = request?.seats ?? null
  const packs = [...new Set(request?.packs ?? [])]

  if (seats !== null && (!Number.isInteger(seats) || seats < 1 || seats > MAX_SEATS)) {
    return no('bad_seats', `Choose between 1 and ${MAX_SEATS} seats.`)
  }
  if (packs.some(p => typeof p !== 'string' || !/^[a-z0-9_]+$/.test(p) || p === 'core')) {
    return no('unknown_pack', 'That pack can’t be bought.')
  }
  if (packs.length && team.accountType !== 'provider') {
    return no('no_packs_here', 'Landlord and agency accounts don’t hold packs.')
  }
  const owned = packs.filter(p => (held ?? []).includes(p))
  if (owned.length) return no('already_held', `This team already has ${owned.join(', ')}.`)
  const missing = packs.filter(p => !prices[packKey(p)])
  if (missing.length) return no('unknown_pack', `${missing.join(', ')} isn’t on sale.`)

  // On a live subscription already: packs are added to it, charged at once;
  // seats change through the `seats` action.
  if (team.subscriptionId) {
    if (seats !== null) return no('use_seats', 'Change the number of seats in Plan and billing.')
    if (!packs.length) return no('already_subscribed', 'This team is on Pro already. Manage it in Manage billing.')
    const blocked = notPaidUp(team)
    if (blocked) return blocked
    return { kind: 'add', prices: packs.map(p => prices[packKey(p)]) }
  }

  const lines = []
  if (team.comped) {
    // Pro for free already: packs only.
    if (seats !== null) return no('comped', 'This team has Pro for free. Only packs can be added.')
    if (!packs.length) return no('nothing_to_buy', 'Choose a pack to add.')
  } else {
    if (seats === null) {
      return no(packs.length ? 'packs_need_pro' : 'bad_seats', packs.length ? 'Packs come with Pro: choose the seats too.' : 'Choose how many seats.')
    }
    if (!prices[PRO_SEAT_KEY]) return no('not_set_up', 'Pro isn’t on sale yet.')
    lines.push({ price: prices[PRO_SEAT_KEY], quantity: seats })
  }
  for (const p of packs) lines.push({ price: prices[packKey(p)], quantity: 1 })
  return { kind: 'checkout', lines }
}

/** Adding to a subscription needs it paid up: Pro now, nothing overdue, not paused (M1). */
function notPaidUp(team) {
  if (team.pastDue) return no('past_due', 'A payment is overdue. Update the card in Manage billing, then add to the plan.')
  if (team.paused) return no('paused', 'Billing is paused. Resume it before adding to the plan.')
  if (!team.isPro) return no('not_pro', 'This team isn’t on Pro just now, so nothing can be added to its plan.')
  return null
}

/**
 * Changing the number of Pro seats on the subscription the team has (E6d, H1).
 *   { kind: 'seats', quantity, increase }   what to ask Stripe for
 *   { error, code }                         a refusal
 *
 *   team     as decide()'s
 *   seats    the number wanted
 *   current  the Pro item's quantity on Stripe now, or null when it has none
 *   inUse    people holding seats, and open invitations to one
 */
export function decideSeats({ team, seats, current, inUse }) {
  if (!team.subscriptionId) return no('no_subscription', 'This team isn’t paying for Pro yet. Upgrade to Pro first.')
  if (team.comped) return no('comped', 'This team has Pro for free, with as many seats as it needs.')
  if (!Number.isInteger(seats) || seats < 1 || seats > MAX_SEATS) return no('bad_seats', `Choose between 1 and ${MAX_SEATS} seats.`)
  if (!Number.isInteger(current)) return no('no_pro_seats', 'This team’s subscription has no Pro seats to change.')
  if (seats === current) return no('no_change', `The team already has ${current} ${current === 1 ? 'seat' : 'seats'}.`)
  if (seats > current) {
    const blocked = notPaidUp(team)
    if (blocked) return blocked
    return { kind: 'seats', quantity: seats, increase: true }
  }
  if (seats < (inUse ?? 0)) {
    return no('seats_in_use',
      `${inUse} ${inUse === 1 ? 'person holds a seat or is invited to one' : 'people hold seats or are invited to one'}. Take seats away first, then lower the number.`)
  }
  return { kind: 'seats', quantity: seats, increase: false }
}

/**
 * The form for a pack added to the subscription, or a change of seats.
 * Anything added is charged now and only if paid (always_invoice,
 * error_if_incomplete); a decrease is credited on the next invoice.
 */
export function addPackForm({ subscriptionId, price }) {
  return { subscription: subscriptionId, price, quantity: '1', proration_behavior: 'always_invoice', payment_behavior: 'error_if_incomplete' }
}

export function seatsForm({ quantity, increase }) {
  return increase
    ? { quantity: String(quantity), proration_behavior: 'always_invoice', payment_behavior: 'error_if_incomplete' }
    : { quantity: String(quantity), proration_behavior: 'create_prorations' }
}

/** Stripe refusing because the card was declined (402, a card error): said as such, not as "Stripe couldn't". */
export const cardDeclined = r => r?.status === 402 || r?.data?.error?.type === 'card_error'

/** The Pro seat item on a subscription read from Stripe: { id, quantity }, or null. */
export function proItem(subscription) {
  const item = (subscription?.items?.data ?? []).find(i => i?.price?.lookup_key === PRO_SEAT_KEY)
  return item ? { id: item.id, quantity: Number.isInteger(item.quantity) ? item.quantity : 1 } : null
}

/** Invitations still open to a seat: not accepted, cancelled or expired, and not as an observer (E6e). */
export const openInvites = (rows, now = Date.now()) =>
  (rows ?? []).filter(i => i.seat !== false && !i.accepted_at && !i.cancelled_at && (!i.expires_at || Date.parse(i.expires_at) > now)).length

/**
 * Stripe Checkout's form for a new subscription. The team's id goes on the
 * session and on the subscription it makes: the webhook (E1b) finds the team by
 * the subscription's metadata, every month, for as long as it lasts.
 */
export function checkoutForm({ teamId, lines, customerId, email, base }) {
  const form = {
    mode: 'subscription',
    client_reference_id: teamId,
    'metadata[team_id]': teamId,
    'subscription_data[metadata][team_id]': teamId,
    success_url: `${base}?billing=done`,
    cancel_url: `${base}?billing=cancelled`,
  }
  lines.forEach((line, i) => {
    form[`line_items[${i}][price]`] = line.price
    form[`line_items[${i}][quantity]`] = String(line.quantity)
  })
  // The team's customer when it has one, so its card and invoices stay together.
  if (customerId) form.customer = customerId
  else if (email) form.customer_email = email
  return form
}

/** Stripe takes form bodies, nested keys in brackets. */
export const encodeForm = form =>
  Object.entries(form)
    .filter(([, v]) => v !== undefined && v !== null)
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
    .join('&')

/** The query that finds prices by their lookup keys. */
export const priceQuery = keys => ['active=true', 'limit=100', ...keys.map(k => `lookup_keys[]=${encodeURIComponent(k)}`)].join('&')

/** Stripe's price list as { lookup key: price id }, and what the app shows. */
export function readPrices(list) {
  const ids = {}
  const shown = { currency: null, pro: null, packs: {} }
  for (const p of list?.data ?? []) {
    if (!p?.lookup_key || !p.active) continue
    ids[p.lookup_key] = p.id
    shown.currency ??= p.currency
    const amount = Number.isInteger(p.unit_amount) ? p.unit_amount : null
    if (p.lookup_key === PRO_SEAT_KEY) shown.pro = amount
    const pack = /^pack_([a-z0-9_]+)_monthly$/.exec(p.lookup_key)
    if (pack) shown.packs[pack[1]] = amount
  }
  return { ids, shown }
}
