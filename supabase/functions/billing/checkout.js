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
 *     added to the subscription it has, and seats change in the customer portal.
 *   - A pack the team already holds, as its starter, granted or bought, isn't
 *     sold again.
 *   - No tax: Pemcora isn't registered for GST (M.D., 9 November).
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
 *   team     { accountType, comped, subscriptionId }  subscriptionId when it has a live one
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

  // On a live subscription already: packs are added to it; seats change in the portal.
  if (team.subscriptionId) {
    if (seats !== null) return no('use_portal', 'Change the number of seats in Manage billing.')
    if (!packs.length) return no('already_subscribed', 'This team is on Pro already. Manage it in Manage billing.')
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
