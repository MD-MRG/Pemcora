/**
 * Step E1c: the billing Edge Function (Checkout, the customer portal, prices).
 *
 * Not a browser suite. It loads the function itself, index.ts, in Node, with
 * stand-ins for `Deno`, the Supabase client (as the caller) and Stripe's API.
 *
 *   node tests/billing.mjs
 *
 * What it holds the function to:
 *   - only owners and admins buy or manage (D9), as is_team_admin() says
 *   - Pro per seat, packs per team, and packs only with Pro (D1, D2); a comped
 *     team buys packs alone; a landlord buys no packs; a held pack isn't sold
 *     again
 *   - a team on a live subscription gets packs added to it, not a second one,
 *     and changes seats in the portal
 *   - Checkout carries the team on the session and the subscription, the
 *     team's customer when it has one, and no tax
 *   - prices come from Stripe by lookup key; no secret leaves the function
 */
import { registerHooks } from 'node:module'
import { readFileSync } from 'node:fs'

const log = (k, v, extra = '') => console.log(`${v ? 'PASS' : 'FAIL'}  ${k}${extra ? ' — ' + extra : ''}`)

// ── checkout.js ─────────────────────────────────────────────────────────────
const C = await import('../supabase/functions/billing/checkout.js')
const PRICES = { pro_seat_monthly: 'price_pro', pack_av_monthly: 'price_av', pack_vic_rental_monthly: 'price_vic' }
const provider = { accountType: 'provider', comped: false, subscriptionId: null }
const d = (team, request, held = ['vic_rental']) => C.decide({ team, held, request, prices: PRICES })

let r = d(provider, { seats: 3, packs: ['av'] })
log('Pro per seat, and a pack per team, in one Checkout', r.kind === 'checkout' && JSON.stringify(r.lines) === JSON.stringify([{ price: 'price_pro', quantity: 3 }, { price: 'price_av', quantity: 1 }]))
log('…Pro alone', JSON.stringify(d(provider, { seats: 1 }).lines) === JSON.stringify([{ price: 'price_pro', quantity: 1 }]))
log('a pack without Pro is refused: packs come with Pro (D2)', d(provider, { packs: ['av'] }).code === 'packs_need_pro')
log('no seats and no packs is refused', d(provider, {}).code === 'bad_seats')
log('seats are 1 to 200, whole', [0, -1, 1.5, 201, '3'].every(s => d(provider, { seats: s }).code === 'bad_seats') && d(provider, { seats: 200 }).kind === 'checkout')
log('a pack the team holds isn\'t sold again', d(provider, { seats: 2, packs: ['vic_rental'] }).code === 'already_held')
log('a pack not on sale, core, or not a pack id is refused',
  d(provider, { seats: 2, packs: ['qld_electrical'] }).code === 'unknown_pack' && d(provider, { seats: 2, packs: ['core'] }).code === 'unknown_pack'
  && d(provider, { seats: 2, packs: ['../x'] }).code === 'unknown_pack')
log('the same pack twice is bought once', d(provider, { seats: 1, packs: ['av', 'av'] }).lines.length === 2)
const landlord = { accountType: 'landlord', comped: false, subscriptionId: null }
log('a landlord buys Pro', d(landlord, { seats: 2 }, []).kind === 'checkout')
log('…but no packs', d(landlord, { seats: 2, packs: ['av'] }, []).code === 'no_packs_here')
const comped = { accountType: 'provider', comped: true, subscriptionId: null }
r = d(comped, { packs: ['av'] }, ['vic_rental'])
log('a comped team buys a pack on its own, no seats', r.kind === 'checkout' && JSON.stringify(r.lines) === JSON.stringify([{ price: 'price_av', quantity: 1 }]))
log('…and isn\'t sold seats', d(comped, { seats: 2 }).code === 'comped')
const live = { accountType: 'provider', comped: false, subscriptionId: 'sub_1', isPro: true, pastDue: false, paused: false }
r = d(live, { packs: ['av'] })
log('on a live subscription, a pack is added to it, not a second subscription', r.kind === 'add' && JSON.stringify(r.prices) === '["price_av"]')
log('…seats change through the seats action (E6d), not Checkout or the portal', d(live, { seats: 4 }).code === 'use_seats')
log('…and asking for nothing says it\'s on Pro already', d(live, {}).code === 'already_subscribed')
log('Pro not on sale yet says so', C.decide({ team: provider, held: [], request: { seats: 1 }, prices: {} }).code === 'not_set_up')

// ── E6d: additions charged at once, and only while paid up (M1); seats (H1) ──
log('E6d (M1): no pack added while a payment is overdue', d({ ...live, pastDue: true }, { packs: ['av'] }).code === 'past_due')
log('E6d (M1): …nor while billing is paused', d({ ...live, paused: true }, { packs: ['av'] }).code === 'paused')
log('E6d (M1): …nor while the team isn\'t Pro (day 8 of a declined card, say)', d({ ...live, isPro: false }, { packs: ['av'] }).code === 'not_pro')
log('E6d (M1): a pack is charged now, and only if the card pays',
  JSON.stringify(C.addPackForm({ subscriptionId: 'sub_1', price: 'price_av' }))
  === JSON.stringify({ subscription: 'sub_1', price: 'price_av', quantity: '1', proration_behavior: 'always_invoice', payment_behavior: 'error_if_incomplete' }))
const ds = (team, seats, current = 3, inUse = 2) => C.decideSeats({ team, seats, current, inUse })
r = ds(live, 5)
log('E6d (H1): more seats: charged now, and only if the card pays', r.kind === 'seats' && r.quantity === 5 && r.increase === true
  && JSON.stringify(C.seatsForm(r)) === JSON.stringify({ quantity: '5', proration_behavior: 'always_invoice', payment_behavior: 'error_if_incomplete' }))
r = ds(live, 2)
log('E6d (H1): fewer, down to the people holding seats: credited on the next invoice', r.kind === 'seats' && r.increase === false
  && JSON.stringify(C.seatsForm(r)) === JSON.stringify({ quantity: '2', proration_behavior: 'create_prorations' }))
r = ds(live, 1)
log('E6d (H1): …never below them: take seats away first', r.code === 'seats_in_use' && /2 people/.test(r.error), r.error)
log('E6d (H1): …down to exactly the people holding them is fine', ds(live, 1, 5, 1).kind === 'seats')
log('E6d (H1): more seats while overdue, paused or not Pro: refused',
  ds({ ...live, pastDue: true }, 5).code === 'past_due' && ds({ ...live, paused: true }, 5).code === 'paused' && ds({ ...live, isPro: false }, 5).code === 'not_pro')
log('E6d (H1): …but fewer still goes through while overdue (it only lowers the bill)', ds({ ...live, pastDue: true }, 2).kind === 'seats')
log('E6d (H1): the same number: nothing to change', ds(live, 3).code === 'no_change')
log('E6d (H1): no subscription, comped, no Pro item, or a number out of range: refused',
  ds({ ...live, subscriptionId: null }, 5).code === 'no_subscription' && ds({ ...live, comped: true }, 5).code === 'comped'
  && C.decideSeats({ team: live, seats: 5, current: null, inUse: 1 }).code === 'no_pro_seats'
  && [0, 201, 2.5, '4', null].every(s => ds(live, s).code === 'bad_seats'))
log('E6d: the Pro item read off a subscription', JSON.stringify(C.proItem({ items: { data: [{ id: 'si_av', quantity: 1, price: { lookup_key: 'pack_av_monthly' } }, { id: 'si_pro', quantity: 4, price: { lookup_key: 'pro_seat_monthly' } }] } }))
  === '{"id":"si_pro","quantity":4}' && C.proItem({ items: { data: [] } }) === null)
log('E6d: open invitations only: not accepted, cancelled or expired', C.openInvites([
  { accepted_at: null, cancelled_at: null, expires_at: '2999-01-01T00:00:00Z' },
  { accepted_at: '2026-11-01T00:00:00Z', cancelled_at: null, expires_at: '2999-01-01T00:00:00Z' },
  { accepted_at: null, cancelled_at: '2026-11-01T00:00:00Z', expires_at: '2999-01-01T00:00:00Z' },
  { accepted_at: null, cancelled_at: null, expires_at: '2000-01-01T00:00:00Z' },
  { accepted_at: null, cancelled_at: null, expires_at: '2999-01-01T00:00:00Z', seat: false },
]) === 1)
log('E6d: a declined card is told apart from Stripe failing', C.cardDeclined({ status: 402, data: {} }) && C.cardDeclined({ status: 400, data: { error: { type: 'card_error' } } })
  && !C.cardDeclined({ status: 400, data: { error: { type: 'invalid_request_error' } } }))

// ── limits.js (E6d, L4) ──────────────────────────────────────────────────────
const L = await import('../supabase/functions/billing/limits.js')
let fake = 0
const kept = L.cache(300_000, () => fake)
let loads = 0
const load = async () => ({ ok: true, n: ++loads })
await kept.get('k', load); await kept.get('k', load)
log('E6d (L4): the price list is asked of Stripe once, then kept', loads === 1)
fake = 300_001
await kept.get('k', load)
log('E6d (L4): …for 5 minutes', loads === 2)
const failing = L.cache(300_000, () => fake)
let tries = 0
await failing.get('f', async () => ({ ok: false, n: ++tries })); await failing.get('f', async () => ({ ok: false, n: ++tries }))
log('E6d (L4): …and a refusal isn\'t kept', tries === 2)
fake = 0
const cap = L.limiter({ limit: 3, windowMs: 60_000 }, () => fake)
const allowed = [1, 2, 3, 4].map(() => cap.allow('team-a'))
log('E6d (L4): calls are capped per key per minute', JSON.stringify(allowed) === '[true,true,true,false]')
log('E6d (L4): …each key on its own', cap.allow('team-b'))
fake = 60_001
log('E6d (L4): …and a minute later it may go again', cap.allow('team-a'))

const TEAM = '88888888-8888-4888-8888-888888888888'
let form = C.checkoutForm({ teamId: TEAM, lines: [{ price: 'price_pro', quantity: 3 }, { price: 'price_av', quantity: 1 }], customerId: null, email: 'boss@sparky.test', base: 'https://app.test/pemcora/' })
log('Checkout is a subscription, for this team, on the session and the subscription',
  form.mode === 'subscription' && form.client_reference_id === TEAM && form['metadata[team_id]'] === TEAM && form['subscription_data[metadata][team_id]'] === TEAM)
log('…with its lines', form['line_items[0][price]'] === 'price_pro' && form['line_items[0][quantity]'] === '3' && form['line_items[1][price]'] === 'price_av' && form['line_items[1][quantity]'] === '1')
log('…back to the app, done or cancelled', form.success_url === 'https://app.test/pemcora/?billing=done' && form.cancel_url === 'https://app.test/pemcora/?billing=cancelled')
log('…a new customer by the payer\'s email; no tax of any kind (not GST-registered)',
  form.customer_email === 'boss@sparky.test' && !form.customer && !Object.keys(form).some(k => /tax/i.test(k)))
form = C.checkoutForm({ teamId: TEAM, lines: [], customerId: 'cus_9', email: 'boss@sparky.test', base: 'https://app.test/' })
log('…the team\'s own customer when it has one', form.customer === 'cus_9' && !form.customer_email)
log('forms are encoded as Stripe reads them', C.encodeForm({ 'line_items[0][price]': 'price_1', a: 'x y&z', b: null }) === 'line_items%5B0%5D%5Bprice%5D=price_1&a=x%20y%26z')
log('prices are asked for by lookup key, active only', C.priceQuery(['pro_seat_monthly', 'pack_av_monthly']) === 'active=true&limit=100&lookup_keys[]=pro_seat_monthly&lookup_keys[]=pack_av_monthly')
const read = C.readPrices({ data: [
  { id: 'price_pro', lookup_key: 'pro_seat_monthly', active: true, unit_amount: 2900, currency: 'aud' },
  { id: 'price_av', lookup_key: 'pack_av_monthly', active: true, unit_amount: 1500, currency: 'aud' },
  { id: 'price_old', lookup_key: 'pack_vic_rental_monthly', active: false, unit_amount: 1000, currency: 'aud' },
] })
log('prices read as ids for Checkout, and amounts for the app; an inactive one isn\'t on sale',
  read.ids.pro_seat_monthly === 'price_pro' && read.ids.pack_av_monthly === 'price_av' && !read.ids.pack_vic_rental_monthly
  && read.shown.pro === 2900 && read.shown.packs.av === 1500 && read.shown.currency === 'aud' && !('vic_rental' in read.shown.packs))

// ── index.ts ────────────────────────────────────────────────────────────────
const SOURCE = readFileSync(new URL('../supabase/functions/billing/index.ts', import.meta.url), 'utf8')
log('it never uses the service-role key, nor asks Stripe for tax', !/SERVICE_ROLE/.test(SOURCE) && !/automatic_tax|tax_rates/.test(SOURCE))

const STUB = 'data:text/javascript,' + encodeURIComponent('export const createClient = (...a) => globalThis.__supabase(...a)')
registerHooks({
  resolve: (spec, ctx, next) => (spec.startsWith('jsr:@supabase/supabase-js') ? { url: STUB, shortCircuit: true } : next(spec, ctx)),
})
const env = { SUPABASE_URL: 'https://x.supabase.co', SUPABASE_ANON_KEY: 'anon-key', SUPABASE_SERVICE_ROLE_KEY: 'service-key', STRIPE_SECRET_KEY: 'sk_test_key', INVITE_APP_URL: 'https://md-mrg.github.io/pemcora/' }
let handler
globalThis.Deno = { serve: h => (handler = h), env: { get: k => env[k] } }

// The function's caps and price cache count by the clock: each group of checks
// below starts a minute later than the last (reset()), so they don't trip them.
let clock = Date.parse('2026-11-11T00:00:00Z')
Date.now = () => clock

// The database, as the caller sees it.
const db = {
  admin: true,
  team: { account_type: 'provider' },
  sub: { comped: false, stripe_customer_id: null, stripe_subscription_id: null },
  plan: { is_pro: false },
  held: [{ pack_id: 'vic_rental' }],
  packs: [{ id: 'core' }, { id: 'av' }, { id: 'vic_rental' }],
  members: [{ user_id: 'u1' }, { user_id: 'u2' }],
  invites: [{ accepted_at: null, cancelled_at: null, expires_at: '2999-01-01T00:00:00Z' }],
  email: 'boss@sparky.test',
}
const calls = { made: [], rpc: [], stripe: [] }
const query = rows => {
  const b = {
    select: () => b,
    eq: () => b,
    maybeSingle: async () => ({ data: Array.isArray(rows) ? rows[0] ?? null : rows, error: null }),
    then: (ok, bad) => Promise.resolve({ data: rows, error: null }).then(ok, bad),
  }
  return b
}
globalThis.__supabase = (url, key, options) => {
  calls.made.push({ url, key, options })
  return {
    rpc: async (name, args) => {
      calls.rpc.push({ name, args })
      return { data: name === 'is_team_admin' ? db.admin : name === 'team_entitlements' ? db.plan : null, error: null }
    },
    from: table => query(table === 'teams' ? db.team : table === 'subscriptions' ? db.sub : table === 'team_packs' ? db.held
      : table === 'packs' ? db.packs : table === 'team_members' ? db.members : table === 'team_invites' ? db.invites : []),
    auth: { getUser: async () => ({ data: { user: { email: db.email } } }) },
  }
}
const STRIPE_PRICES = { data: [
  { id: 'price_pro', lookup_key: 'pro_seat_monthly', active: true, unit_amount: 2900, currency: 'aud' },
  { id: 'price_av', lookup_key: 'pack_av_monthly', active: true, unit_amount: 1500, currency: 'aud' },
  { id: 'price_vic', lookup_key: 'pack_vic_rental_monthly', active: true, unit_amount: 1500, currency: 'aud' },
] }
const stripe = { fail: false, declined: false }
const LIVE_SUB = { id: 'sub_1', items: { data: [
  { id: 'si_pro', quantity: 3, price: { lookup_key: 'pro_seat_monthly' } },
  { id: 'si_vic', quantity: 1, price: { lookup_key: 'pack_vic_rental_monthly' } },
] } }
globalThis.fetch = async (url, init = {}) => {
  const u = new URL(url)
  calls.stripe.push({ path: u.pathname, search: decodeURIComponent(u.search), method: init.method, headers: init.headers, body: init.body ? new URLSearchParams(init.body) : null })
  if (stripe.fail) return new Response(JSON.stringify({ error: { message: 'No such price' } }), { status: 400 })
  if (stripe.declined && init.method === 'POST' && u.pathname.startsWith('/v1/subscription_items')) {
    return new Response(JSON.stringify({ error: { type: 'card_error', code: 'card_declined', message: 'Your card was declined.' } }), { status: 402 })
  }
  if (u.pathname === '/v1/prices') return new Response(JSON.stringify(STRIPE_PRICES))
  if (u.pathname === '/v1/subscriptions/sub_1') return new Response(JSON.stringify(LIVE_SUB))
  if (u.pathname === '/v1/subscription_items/si_pro') return new Response(JSON.stringify({ id: 'si_pro' }))
  if (u.pathname === '/v1/checkout/sessions') return new Response(JSON.stringify({ url: 'https://checkout.stripe.com/c/pay/cs_test_1' }))
  if (u.pathname === '/v1/billing_portal/sessions') return new Response(JSON.stringify({ url: 'https://billing.stripe.com/p/session/bps_1' }))
  if (u.pathname === '/v1/subscription_items') return new Response(JSON.stringify({ id: 'si_1' }))
  return new Response('{}', { status: 404 })
}
const errors = []
console.error = (...a) => errors.push(a.join(' '))

await import('../supabase/functions/billing/index.ts')
log('the function starts', typeof handler === 'function')

const call = async (body, headers = { Authorization: 'Bearer caller-jwt' }) => {
  const res = await handler(new Request('https://x.supabase.co/functions/v1/billing', { method: 'POST', headers, body: JSON.stringify(body) }))
  return { status: res.status, body: await res.json().catch(() => null) }
}
const reset = () => {
  clock += 61_000
  calls.made.length = 0
  calls.rpc.length = 0
  calls.stripe.length = 0
}
const stripeCall = path => calls.stripe.find(c => c.path === path)

reset()
let res = await call({ action: 'prices' })
log('prices: Pro and each pack, from Stripe', res.status === 200 && res.body.pro === 2900 && res.body.packs.av === 1500 && res.body.currency === 'aud', JSON.stringify(res.body))
log('…asked for by lookup key, core left out', /lookup_keys\[\]=pro_seat_monthly/.test(stripeCall('/v1/prices')?.search ?? '') && /pack_av_monthly/.test(stripeCall('/v1/prices').search) && !/pack_core/.test(stripeCall('/v1/prices').search))
log('…with the secret key, signed in as the caller (no admin needed)', stripeCall('/v1/prices').headers.Authorization === 'Bearer sk_test_key' && calls.made[0]?.key === 'anon-key'
  && calls.made[0]?.options?.global?.headers?.Authorization === 'Bearer caller-jwt' && !calls.rpc.length)

reset()
res = await call({ action: 'checkout', teamId: TEAM, seats: 3, packs: ['av'] })
const co = stripeCall('/v1/checkout/sessions')
log('checkout: an owner or admin gets Stripe\'s Checkout page', res.status === 200 && res.body.url === 'https://checkout.stripe.com/c/pay/cs_test_1', JSON.stringify(res.body))
log('…asked as the caller whether they\'re an admin of that team', calls.rpc[0]?.name === 'is_team_admin' && calls.rpc[0]?.args?._team_id === TEAM)
log('…a subscription for the team, Pro × 3 and the pack, back to the app',
  co?.method === 'POST' && co.body.get('mode') === 'subscription' && co.body.get('subscription_data[metadata][team_id]') === TEAM
  && co.body.get('line_items[0][price]') === 'price_pro' && co.body.get('line_items[0][quantity]') === '3' && co.body.get('line_items[1][price]') === 'price_av'
  && co.body.get('success_url') === 'https://md-mrg.github.io/pemcora/?billing=done')
log('…a new customer by the payer\'s email, and no tax', co?.body.get('customer_email') === 'boss@sparky.test' && ![...(co?.body.keys() ?? [])].some(k => /tax/.test(k)))

reset()
db.admin = false
res = await call({ action: 'checkout', teamId: TEAM, seats: 3 })
log('a member who isn\'t an owner or admin is refused, and Stripe is never asked', res.status === 403 && res.body.code === 'not_admin' && calls.stripe.length === 0)
res = await call({ action: 'portal', teamId: TEAM })
log('…nor opens the portal', res.status === 403 && calls.stripe.length === 0)
db.admin = null
res = await call({ action: 'checkout', teamId: TEAM, seats: 3 })
log('an admin check that answers nothing (an error) refuses too', res.status === 403 && calls.stripe.length === 0)
db.admin = true

reset()
res = await call({ action: 'checkout', teamId: TEAM, packs: ['av'] })
log('a pack without Pro: refused in words, with its code, and no Checkout', res.status === 400 && res.body.code === 'packs_need_pro' && !stripeCall('/v1/checkout/sessions'))

reset()
db.sub = { comped: false, stripe_customer_id: 'cus_1', stripe_subscription_id: 'sub_1', status: 'active', paused_until: null }
db.plan = { is_pro: true }
res = await call({ action: 'checkout', teamId: TEAM, packs: ['av'] })
const added = stripeCall('/v1/subscription_items')
log('on a live subscription: the pack is added to it, charged now and only if paid (E6d), no Checkout',
  res.status === 200 && JSON.stringify(res.body.added) === '["av"]' && added?.body.get('subscription') === 'sub_1' && added?.body.get('price') === 'price_av'
  && added?.body.get('proration_behavior') === 'always_invoice' && added?.body.get('payment_behavior') === 'error_if_incomplete'
  && !stripeCall('/v1/checkout/sessions'))
log('…once per minute, whatever the taps', /^add-sub_1-price_av-\d+$/.test(added?.headers['Idempotency-Key'] ?? ''))
log('E6d (M1): …having asked whether the team is Pro now', calls.rpc.some(c => c.name === 'team_entitlements' && c.args?.p_team_id === TEAM))

reset()
stripe.declined = true
res = await call({ action: 'checkout', teamId: TEAM, packs: ['av'] })
log('E6d (M1): a declined card: 402, said plainly, nothing added', res.status === 402 && res.body.code === 'card_declined' && /declined/.test(res.body.error)
  && !/Your card was declined/.test(JSON.stringify(res.body)))
stripe.declined = false

for (const [what, sub, plan, code] of [
  ['overdue', { status: 'past_due', paused_until: null }, { is_pro: true }, 'past_due'],
  ['paused', { status: 'active', paused_until: '2026-12-01T00:00:00Z' }, { is_pro: true }, 'paused'],
  ['not Pro (day 8 of a declined card)', { status: 'past_due', paused_until: null }, { is_pro: false }, 'past_due'],
  ['not Pro', { status: 'active', paused_until: null }, { is_pro: false }, 'not_pro'],
]) {
  reset()
  db.sub = { ...db.sub, ...sub }
  db.plan = plan
  res = await call({ action: 'checkout', teamId: TEAM, packs: ['av'] })
  log(`E6d (M1): no pack added while ${what}`, res.status === 400 && res.body.code === code && !stripeCall('/v1/subscription_items'), JSON.stringify(res.body))
}
db.sub = { comped: false, stripe_customer_id: 'cus_1', stripe_subscription_id: 'sub_1', status: 'active', paused_until: null }
db.plan = { is_pro: true }

// Seats (E6d, H1): Stripe's Pro item has 3; two members and one open invitation hold them.
reset()
res = await call({ action: 'seats', teamId: TEAM, seats: 5 })
let seatCall = calls.stripe.find(c => c.path === '/v1/subscription_items/si_pro')
log('E6d (H1): more seats: the Pro item on the team\'s subscription, read fresh from Stripe',
  res.status === 200 && res.body.seats === 5 && calls.stripe.some(c => c.path === '/v1/subscriptions/sub_1' && c.method === 'GET'), JSON.stringify(res.body))
log('E6d (H1): …set to 5, charged now and only if paid', seatCall?.method === 'POST' && seatCall.body.get('quantity') === '5'
  && seatCall.body.get('proration_behavior') === 'always_invoice' && seatCall.body.get('payment_behavior') === 'error_if_incomplete')
log('E6d (H1): …once per minute, whatever the taps', /^seats-sub_1-5-\d+$/.test(seatCall?.headers['Idempotency-Key'] ?? ''))
reset()
res = await call({ action: 'seats', teamId: TEAM, seats: 2 })
log('E6d (H1): fewer seats than people holding them or invited: refused, Stripe not changed',
  res.status === 400 && res.body.code === 'seats_in_use' && !calls.stripe.some(c => c.method === 'POST'), JSON.stringify(res.body))
reset()
db.invites = []
res = await call({ action: 'seats', teamId: TEAM, seats: 2 })
seatCall = calls.stripe.find(c => c.path === '/v1/subscription_items/si_pro')
log('E6d (H1): down to the people holding them: credited on the next invoice, no payment asked',
  res.status === 200 && seatCall?.body.get('quantity') === '2' && seatCall.body.get('proration_behavior') === 'create_prorations'
  && !seatCall.body.get('payment_behavior'))
db.invites = [{ accepted_at: null, cancelled_at: null, expires_at: '2999-01-01T00:00:00Z' }]
reset()
db.members = [{ user_id: 'u1', has_seat: true }, { user_id: 'u2', has_seat: true }, { user_id: 'u3', has_seat: false }]
db.invites = [{ accepted_at: null, cancelled_at: null, expires_at: '2999-01-01T00:00:00Z', seat: false }]
res = await call({ action: 'seats', teamId: TEAM, seats: 2 })
log('E6e: observers, and invitations as one, hold no seat: down to the two holding seats is fine',
  res.status === 200 && calls.stripe.find(c => c.path === '/v1/subscription_items/si_pro')?.body.get('quantity') === '2', JSON.stringify(res.body))
reset()
res = await call({ action: 'seats', teamId: TEAM, seats: 1 })
log('E6e: …but not below them', res.status === 400 && res.body.code === 'seats_in_use' && /2 people/.test(res.body.error), JSON.stringify(res.body))
db.members = [{ user_id: 'u1' }, { user_id: 'u2' }]
db.invites = [{ accepted_at: null, cancelled_at: null, expires_at: '2999-01-01T00:00:00Z' }]
reset()
stripe.declined = true
res = await call({ action: 'seats', teamId: TEAM, seats: 6 })
log('E6d (H1): more seats with a declined card: 402, nothing added', res.status === 402 && res.body.code === 'card_declined')
stripe.declined = false
reset()
db.sub = { ...db.sub, status: 'past_due' }
res = await call({ action: 'seats', teamId: TEAM, seats: 6 })
log('E6d (H1): more seats while overdue: refused before Stripe is changed', res.status === 400 && res.body.code === 'past_due' && !calls.stripe.some(c => c.method === 'POST'))
db.sub = { ...db.sub, status: 'active' }
reset()
db.admin = false
res = await call({ action: 'seats', teamId: TEAM, seats: 6 })
log('E6d (H1): a member who isn\'t an owner or admin can\'t change seats', res.status === 403 && res.body.code === 'not_admin' && calls.stripe.length === 0)
db.admin = true
reset()
db.sub = { comped: false, stripe_customer_id: null, stripe_subscription_id: null }
res = await call({ action: 'seats', teamId: TEAM, seats: 6 })
log('E6d (H1): a team not paying for Pro yet is told to upgrade, Stripe not asked', res.status === 400 && res.body.code === 'no_subscription' && calls.stripe.length === 0)
db.sub = { comped: false, stripe_customer_id: 'cus_1', stripe_subscription_id: 'sub_1', status: 'active', paused_until: null }

reset()
res = await call({ action: 'portal', teamId: TEAM })
const portal = stripeCall('/v1/billing_portal/sessions')
log('portal: the team\'s own customer, back to the app', res.status === 200 && res.body.url === 'https://billing.stripe.com/p/session/bps_1'
  && portal?.body.get('customer') === 'cus_1' && portal?.body.get('return_url') === 'https://md-mrg.github.io/pemcora/')

reset()
db.sub = { comped: true, stripe_customer_id: 'cus_c', stripe_subscription_id: null }
res = await call({ action: 'checkout', teamId: TEAM, packs: ['av'] })
const compedCo = stripeCall('/v1/checkout/sessions')
log('a comped team: Checkout for the pack alone, under its customer', res.status === 200 && compedCo?.body.get('line_items[0][price]') === 'price_av' && !compedCo?.body.get('line_items[1][price]') && compedCo?.body.get('customer') === 'cus_c')

reset()
db.sub = { comped: false, stripe_customer_id: null, stripe_subscription_id: null }
res = await call({ action: 'portal', teamId: TEAM })
log('portal with nothing paid yet says so', res.status === 400 && res.body.code === 'no_customer' && calls.stripe.length === 0)

reset()
db.team = { account_type: 'landlord' }
db.held = []
res = await call({ action: 'checkout', teamId: TEAM, seats: 2, packs: ['av'] })
log('a landlord asking for a pack is refused', res.status === 400 && res.body.code === 'no_packs_here')
res = await call({ action: 'checkout', teamId: TEAM, seats: 2 })
log('…and buys Pro', res.status === 200 && !!res.body.url)
db.team = { account_type: 'provider' }
db.held = [{ pack_id: 'vic_rental' }]

reset()
stripe.fail = true
res = await call({ action: 'checkout', teamId: TEAM, seats: 1 })
log('Stripe refusing: 502 in plain words, Stripe\'s own message kept to the log', res.status === 502 && res.body.code === 'stripe' && !/No such price/.test(JSON.stringify(res.body)) && errors.some(e => /No such price/.test(e)))
stripe.fail = false

reset()
res = await call({ action: 'checkout', teamId: TEAM, seats: 1 }, {})
log('signed out: 401, nothing asked', res.status === 401 && calls.stripe.length === 0 && calls.rpc.length === 0)
res = await call({ action: 'checkout', teamId: 'not-a-team', seats: 1 })
log('a team that isn\'t one: refused before anything is asked', res.status === 400 && res.body.code === 'bad_team' && calls.rpc.length === 0)
res = await call({ action: 'refund' })
log('an unknown action is refused', res.status === 400)
const pre = await handler(new Request('https://x', { method: 'OPTIONS' }))
log('a preflight is answered', pre.status === 200)

// E6d (L4): the price list kept, and calls that reach Stripe capped.
const jwt = sub => `Bearer x.${Buffer.from(JSON.stringify({ sub })).toString('base64url')}.y`
clock += 6 * 60_000
reset()
await call({ action: 'prices' })
await call({ action: 'prices' })
const priceReads = () => calls.stripe.filter(c => c.path === '/v1/prices').length
log('E6d (L4): prices asked twice in a row: Stripe asked once', priceReads() === 1, String(priceReads()))
reset()
await call({ action: 'checkout', teamId: TEAM, packs: ['av'] })
log('E6d (L4): …and Checkout uses the same kept list', priceReads() === 0)
reset()
db.sub = { comped: false, stripe_customer_id: 'cus_1', stripe_subscription_id: 'sub_1', status: 'active', paused_until: null }
const portals = []
for (let i = 0; i < 11; i++) portals.push((await call({ action: 'portal', teamId: TEAM })).status)
log('E6d (L4): ten calls for one team in a minute go through; the eleventh is told to wait, Stripe not asked',
  portals.slice(0, 10).every(s => s === 200) && portals[10] === 429 && calls.stripe.filter(c => c.path === '/v1/billing_portal/sessions').length === 10,
  JSON.stringify(portals))
reset()
res = await call({ action: 'portal', teamId: '99999999-9999-4999-8999-999999999999' })
log('E6d (L4): …another team isn\'t held up by it', res.status === 200)
reset()
db.admin = false
for (let i = 0; i < 12; i++) await call({ action: 'portal', teamId: TEAM }, { Authorization: jwt(`outsider-${i}`) })
db.admin = true
res = await call({ action: 'portal', teamId: TEAM })
log('E6d (L4): someone who isn\'t an owner or admin can\'t use up a team\'s calls', res.status === 200, String(res.status))
reset()
const pricesAsked = []
for (let i = 0; i < 31; i++) pricesAsked.push((await call({ action: 'prices' })).status)
log('E6d (L4): one login: 30 calls a minute, then told to wait', pricesAsked.slice(0, 30).every(s => s === 200) && pricesAsked[30] === 429)
res = await call({ action: 'prices' }, { Authorization: jwt('someone-else') })
log('E6d (L4): …another login isn\'t', res.status === 200)
reset()
delete env.STRIPE_SECRET_KEY
reset()
res = await call({ action: 'prices' })
log('with no secret key set: says billing isn\'t set up, asks nobody', res.status === 503 && res.body.code === 'not_set_up' && calls.stripe.length === 0)
env.STRIPE_SECRET_KEY = 'sk_test_key'
log('no secret ever appears in an answer or the log', !errors.some(e => /sk_test_key|service-key/.test(e)))
