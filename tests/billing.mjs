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
const live = { accountType: 'provider', comped: false, subscriptionId: 'sub_1' }
r = d(live, { packs: ['av'] })
log('on a live subscription, a pack is added to it, not a second subscription', r.kind === 'add' && JSON.stringify(r.prices) === '["price_av"]')
log('…seats change in the portal', d(live, { seats: 4 }).code === 'use_portal')
log('…and asking for nothing says it\'s on Pro already', d(live, {}).code === 'already_subscribed')
log('Pro not on sale yet says so', C.decide({ team: provider, held: [], request: { seats: 1 }, prices: {} }).code === 'not_set_up')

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

// The database, as the caller sees it.
const db = {
  admin: true,
  team: { account_type: 'provider' },
  sub: { comped: false, stripe_customer_id: null, stripe_subscription_id: null },
  held: [{ pack_id: 'vic_rental' }],
  packs: [{ id: 'core' }, { id: 'av' }, { id: 'vic_rental' }],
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
      return { data: name === 'is_team_admin' ? db.admin : null, error: null }
    },
    from: table => query(table === 'teams' ? db.team : table === 'subscriptions' ? db.sub : table === 'team_packs' ? db.held : table === 'packs' ? db.packs : []),
    auth: { getUser: async () => ({ data: { user: { email: db.email } } }) },
  }
}
const STRIPE_PRICES = { data: [
  { id: 'price_pro', lookup_key: 'pro_seat_monthly', active: true, unit_amount: 2900, currency: 'aud' },
  { id: 'price_av', lookup_key: 'pack_av_monthly', active: true, unit_amount: 1500, currency: 'aud' },
  { id: 'price_vic', lookup_key: 'pack_vic_rental_monthly', active: true, unit_amount: 1500, currency: 'aud' },
] }
const stripe = { fail: false }
globalThis.fetch = async (url, init = {}) => {
  const u = new URL(url)
  calls.stripe.push({ path: u.pathname, search: decodeURIComponent(u.search), method: init.method, headers: init.headers, body: init.body ? new URLSearchParams(init.body) : null })
  if (stripe.fail) return new Response(JSON.stringify({ error: { message: 'No such price' } }), { status: 400 })
  if (u.pathname === '/v1/prices') return new Response(JSON.stringify(STRIPE_PRICES))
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
db.sub = { comped: false, stripe_customer_id: 'cus_1', stripe_subscription_id: 'sub_1' }
res = await call({ action: 'checkout', teamId: TEAM, packs: ['av'] })
const added = stripeCall('/v1/subscription_items')
log('on a live subscription: the pack is added to it, charged pro rata, no Checkout',
  res.status === 200 && JSON.stringify(res.body.added) === '["av"]' && added?.body.get('subscription') === 'sub_1' && added?.body.get('price') === 'price_av'
  && added?.body.get('proration_behavior') === 'create_prorations' && !stripeCall('/v1/checkout/sessions'))
log('…once per minute, whatever the taps', /^add-sub_1-price_av-\d+$/.test(added?.headers['Idempotency-Key'] ?? ''))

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
delete env.STRIPE_SECRET_KEY
reset()
res = await call({ action: 'prices' })
log('with no secret key set: says billing isn\'t set up, asks nobody', res.status === 503 && res.body.code === 'not_set_up' && calls.stripe.length === 0)
env.STRIPE_SECRET_KEY = 'sk_test_key'
log('no secret ever appears in an answer or the log', !errors.some(e => /sk_test_key|service-key/.test(e)))
