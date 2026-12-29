/**
 * Step E1b: the stripe-webhook Edge Function.
 *
 * Not a browser suite. It loads the function itself, index.ts, in Node: Node
 * strips its types, a hook stands in for the Supabase client, and `Deno`,
 * Stripe's API and the database are stand-ins too. Events are signed here with
 * Node's own HMAC, not the function's, so a mistake in signature.js can't hide
 * itself. The SQL suite proves apply_billing() (E1a).
 *
 *   node tests/stripe-webhook.mjs
 *
 * What it holds the function to:
 *   - nothing is read or written for an event Stripe didn't sign, signed with
 *     another secret, changed after signing, or signed more than 5 minutes ago
 *   - only the six events it listens to, and only ones about a subscription
 *   - the subscription is read fresh from Stripe, with the secret key
 *   - apply_billing() gets the team from the subscription, Stripe's own status,
 *     the Pro seats and add-on packs by lookup key, the period end and cancel
 *     date, and when a payment was declined, in both of Stripe's API shapes
 *   - it calls apply_billing() with the service-role key, and only that
 *   - 200 whatever apply_billing() decides; 500 when Stripe or the database fails
 */
import { registerHooks } from 'node:module'
import { createHmac } from 'node:crypto'
import { readFileSync } from 'node:fs'

const log = (k, v, extra = '') => console.log(`${v ? 'PASS' : 'FAIL'}  ${k}${extra ? ' — ' + extra : ''}`)

const SECRET = 'whsec_test_secret'
const sign = (body, t = Math.floor(Date.now() / 1000), secret = SECRET) =>
  `t=${t},v1=${createHmac('sha256', secret).update(`${t}.${body}`).digest('hex')}`

// ── signature.js ────────────────────────────────────────────────────────────
const S = await import('../supabase/functions/stripe-webhook/signature.js')
const NOW = 1731150000
const BODY = '{"id":"evt_1","type":"invoice.paid"}'
log('a body Stripe signed passes', (await S.verifyStripeSignature(BODY, sign(BODY, NOW), SECRET, NOW)).ok === true)
log('…the function signs as Stripe does', (await S.signPayload(SECRET, NOW, BODY)) === createHmac('sha256', SECRET).update(`${NOW}.${BODY}`).digest('hex'))
log('…one of several signatures matching is enough (a secret being rolled)',
  (await S.verifyStripeSignature(BODY, `t=${NOW},v1=${'0'.repeat(64)},v1=${createHmac('sha256', SECRET).update(`${NOW}.${BODY}`).digest('hex')}`, SECRET, NOW)).ok)
log('another secret is turned away', (await S.verifyStripeSignature(BODY, sign(BODY, NOW, 'whsec_other'), SECRET, NOW)).reason === 'mismatch')
log('a body changed after signing is turned away', (await S.verifyStripeSignature(BODY.replace('evt_1', 'evt_2'), sign(BODY, NOW), SECRET, NOW)).reason === 'mismatch')
log('a signature over 5 minutes old is turned away', (await S.verifyStripeSignature(BODY, sign(BODY, NOW - 301), SECRET, NOW)).reason === 'too-old'
  && (await S.verifyStripeSignature(BODY, sign(BODY, NOW - 300), SECRET, NOW)).ok)
log('…and one from the future too', (await S.verifyStripeSignature(BODY, sign(BODY, NOW + 301), SECRET, NOW)).reason === 'too-old')
log('no header, a header that isn\'t one, or only an old-style v0: turned away',
  (await S.verifyStripeSignature(BODY, null, SECRET, NOW)).reason === 'no-signature'
  && (await S.verifyStripeSignature(BODY, 'nonsense', SECRET, NOW)).reason === 'no-signature'
  && (await S.verifyStripeSignature(BODY, `t=${NOW},v0=${'a'.repeat(64)}`, SECRET, NOW)).reason === 'no-signature')
log('with no secret set, nothing passes', (await S.verifyStripeSignature(BODY, sign(BODY, NOW), '', NOW)).ok === false)

// ── billing-args.js ─────────────────────────────────────────────────────────
const B = await import('../supabase/functions/stripe-webhook/billing-args.js')
const TEAM = '77777777-7777-4777-8777-777777777777'
const item = (key, quantity = 1, end = 1733742000) => ({ quantity, price: { lookup_key: key }, current_period_end: end })
const SUB = {
  id: 'sub_1', object: 'subscription', customer: 'cus_1', status: 'active', metadata: { team_id: TEAM },
  cancel_at: null, cancel_at_period_end: false,
  items: { data: [item('pro_seat_monthly', 3), item('pack_vic_rental_monthly'), item('pack_av_monthly'), item('something_else')] },
}
const ev = (type, object, created = 1731150000) => ({ id: `evt_${type}`, type, created, data: { object } })

log('the subscription an event is about, for each of the six',
  B.subscriptionIdOf(ev('checkout.session.completed', { mode: 'subscription', subscription: 'sub_1' })) === 'sub_1'
  && B.subscriptionIdOf(ev('customer.subscription.updated', { id: 'sub_1' })) === 'sub_1'
  && B.subscriptionIdOf(ev('customer.subscription.created', { id: 'sub_1' })) === 'sub_1'
  && B.subscriptionIdOf(ev('customer.subscription.deleted', { id: 'sub_1' })) === 'sub_1'
  && B.subscriptionIdOf(ev('invoice.paid', { subscription: 'sub_1' })) === 'sub_1'
  && B.subscriptionIdOf(ev('invoice.payment_failed', { subscription: { id: 'sub_1' } })) === 'sub_1')
log('…an invoice in Stripe\'s newer shape', B.subscriptionIdOf(ev('invoice.paid', { parent: { subscription_details: { subscription: 'sub_9' } } })) === 'sub_9')
log('…none for a one-off payment, an invoice without one, or an event not listened to',
  B.subscriptionIdOf(ev('checkout.session.completed', { mode: 'payment', subscription: 'sub_x' })) === null
  && B.subscriptionIdOf(ev('invoice.paid', {})) === null
  && B.subscriptionIdOf(ev('customer.created', { id: 'cus_1' })) === null)

let a = B.billingArgs(ev('customer.subscription.updated', { id: 'sub_1' }), SUB)
log('seats are the Pro item\'s quantity; packs from their lookup keys, in order', a.p_seats === 3 && JSON.stringify(a.p_addon_packs) === '["av","vic_rental"]', JSON.stringify(a))
log('the team, customer, subscription and Stripe\'s own status', a.p_team_id === TEAM && a.p_customer_id === 'cus_1' && a.p_subscription_id === 'sub_1' && a.p_status === 'active')
log('the event\'s id, type and time', a.p_event_id === 'evt_customer.subscription.updated' && a.p_event_type === 'customer.subscription.updated' && a.p_event_created === '2024-11-09T11:00:00.000Z', a.p_event_created)
log('the period end from the items (newer API)', a.p_current_period_end === new Date(1733742000 * 1000).toISOString())
log('not cancelling: no cancel date; not declined: no past-due date', a.p_cancel_at === null && a.p_past_due_since === null)
a = B.billingArgs(ev('customer.subscription.updated', { id: 'sub_1' }), { ...SUB, items: { data: [{ quantity: 2, price: { lookup_key: 'pro_seat_monthly' } }] }, current_period_end: 1733000000, cancel_at_period_end: true })
log('the period end from the subscription (older API), and cancelling at its end', a.p_current_period_end === new Date(1733000000 * 1000).toISOString() && a.p_cancel_at === a.p_current_period_end && a.p_seats === 2)
a = B.billingArgs(ev('customer.subscription.updated', { id: 'sub_1' }), { ...SUB, cancel_at: 1732000000 })
log('a set cancel date is taken as it is', a.p_cancel_at === new Date(1732000000 * 1000).toISOString())
a = B.billingArgs(ev('invoice.payment_failed', { subscription: 'sub_1' }, 1731200000), { ...SUB, status: 'past_due' })
log('a declined payment: past due from when it was declined', a.p_past_due_since === new Date(1731200000 * 1000).toISOString() && a.p_status === 'past_due')
a = B.billingArgs(ev('customer.subscription.updated', { id: 'sub_1' }), { ...SUB, items: { data: [item('pack_av_monthly')] } })
log('a subscription with no Pro item: no seats (apply_billing makes it Free)', a.p_seats === null && JSON.stringify(a.p_addon_packs) === '["av"]')
a = B.billingArgs(ev('checkout.session.completed', { mode: 'subscription', subscription: 'sub_1', metadata: { team_id: TEAM.toUpperCase() } }), { ...SUB, metadata: {} })
log('a new subscription without the team yet: the Checkout\'s team, lower case', a.p_team_id === TEAM)
a = B.billingArgs(ev('customer.subscription.updated', { id: 'sub_1' }), { ...SUB, metadata: { team_id: 'not-a-team' } })
log('a team id that isn\'t one goes as none (kept as unknown_team)', a.p_team_id === null)
log('the customer as an object reads as its id', B.billingArgs(ev('invoice.paid', { subscription: 'sub_1' }), { ...SUB, customer: { id: 'cus_7' } }).p_customer_id === 'cus_7')
// E6d, from the pre-E6 review (L3): a Payment Link sets client_reference_id from its own URL.
a = B.billingArgs(ev('checkout.session.completed', { mode: 'subscription', subscription: 'sub_1', client_reference_id: TEAM }), { ...SUB, metadata: {} })
log('E6d (L3): Checkout\'s client_reference_id alone never names the team (a Payment Link sets it from its URL)', a.p_team_id === null, JSON.stringify(a.p_team_id))
a = B.billingArgs(ev('checkout.session.completed', { mode: 'subscription', subscription: 'sub_1', client_reference_id: '11111111-1111-4111-8111-111111111111', metadata: { team_id: TEAM } }), { ...SUB, metadata: {} })
log('E6d (L3): …only our own metadata does, whatever client_reference_id says', a.p_team_id === TEAM)
// E6d, paused (S1).
a = B.billingArgs(ev('customer.subscription.updated', { id: 'sub_1' }), SUB)
log('E6d (S1): not paused: p_paused false', a.p_paused === false)
a = B.billingArgs(ev('customer.subscription.updated', { id: 'sub_1' }), { ...SUB, pause_collection: { behavior: 'void', resumes_at: null } })
log('E6d (S1): pause_collection set (status still active): p_paused true', a.p_paused === true && a.p_status === 'active')
a = B.billingArgs(ev('customer.subscription.updated', { id: 'sub_1' }), { ...SUB, status: 'paused' })
log('E6d (S1): Stripe\'s own paused status: p_paused true', a.p_paused === true && a.p_status === 'paused')
log('E6d (S1): pause_collection cleared (null) on resuming: p_paused false',
  B.billingArgs(ev('customer.subscription.updated', { id: 'sub_1' }), { ...SUB, pause_collection: null }).p_paused === false)
log('E6d: the arguments are exactly apply_billing()\'s parameters, p_paused included',
  JSON.stringify(Object.keys(B.billingArgs(ev('invoice.paid', { subscription: 'sub_1' }), SUB))) === JSON.stringify([
    'p_event_id', 'p_event_type', 'p_event_created', 'p_team_id', 'p_customer_id', 'p_subscription_id', 'p_status',
    'p_seats', 'p_current_period_end', 'p_cancel_at', 'p_past_due_since', 'p_addon_packs', 'p_paused']))

// ── index.ts, the handler ───────────────────────────────────────────────────
const SOURCE = readFileSync(new URL('../supabase/functions/stripe-webhook/index.ts', import.meta.url), 'utf8')
log('the deploy note says the platform\'s login check is off', SOURCE.includes('--no-verify-jwt'))

const STUB = 'data:text/javascript,' + encodeURIComponent('export const createClient = (...a) => globalThis.__supabase(...a)')
registerHooks({
  resolve: (spec, ctx, next) => (spec.startsWith('jsr:@supabase/supabase-js') ? { url: STUB, shortCircuit: true } : next(spec, ctx)),
})

const env = { SUPABASE_URL: 'https://x.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'service-key', SUPABASE_ANON_KEY: 'anon-key', STRIPE_SECRET_KEY: 'sk_test_key', STRIPE_WEBHOOK_SECRET: SECRET }
let handler
globalThis.Deno = { serve: h => (handler = h), env: { get: k => env[k] } }

const server = { sub: SUB, stripeStatus: 200, stripeDown: false, rpcError: null, outcome: { outcome: 'applied', is_pro: true, unknown_packs: [] } }
const calls = { stripe: [], rpc: [], made: [] }
globalThis.__supabase = (url, key, options) => {
  calls.made.push({ url, key, options })
  return {
    rpc: async (name, args) => {
      calls.rpc.push({ name, args })
      return server.rpcError ? { data: null, error: server.rpcError } : { data: server.outcome, error: null }
    },
  }
}
globalThis.fetch = async (url, init) => {
  calls.stripe.push({ url, init })
  if (server.stripeDown) throw new TypeError('fetch failed')
  return new Response(JSON.stringify(server.sub), { status: server.stripeStatus })
}
const quiet = { warn: [], error: [] }
console.warn = (...a) => quiet.warn.push(a.join(' '))
console.error = (...a) => quiet.error.push(a.join(' '))

await import('../supabase/functions/stripe-webhook/index.ts')
log('the function starts', typeof handler === 'function')

const post = async (event, { signature, raw } = {}) => {
  const body = raw ?? JSON.stringify(event)
  const res = await handler(new Request('https://x.supabase.co/functions/v1/stripe-webhook', {
    method: 'POST', body, headers: { 'Stripe-Signature': signature ?? sign(body) },
  }))
  return { status: res.status, body: await res.json().catch(() => null) }
}
const reset = () => {
  calls.stripe.length = 0
  calls.rpc.length = 0
  calls.made.length = 0
  quiet.warn.length = 0
  quiet.error.length = 0
}
const UPDATED = ev('customer.subscription.updated', { id: 'sub_1', status: 'incomplete' }, Math.floor(Date.now() / 1000))

reset()
let r = await post(UPDATED)
log('a signed event is applied: 200 with the outcome', r.status === 200 && r.body.outcome === 'applied' && r.body.is_pro === true, JSON.stringify(r.body))
log('…reading the subscription fresh from Stripe, with the secret key',
  calls.stripe.length === 1 && calls.stripe[0].url === 'https://api.stripe.com/v1/subscriptions/sub_1' && calls.stripe[0].init.headers.Authorization === 'Bearer sk_test_key')
log('…and its status, not the event\'s old copy', calls.rpc[0]?.args.p_status === 'active')
log('…calling apply_billing(), and nothing else', calls.rpc.length === 1 && calls.rpc[0].name === 'apply_billing'
  && JSON.stringify(calls.rpc[0].args) === JSON.stringify(B.billingArgs(UPDATED, SUB)))
log('…with the service-role key, and no login kept', calls.made[0]?.key === 'service-key' && calls.made[0]?.options?.auth?.persistSession === false)

for (const [what, opts] of [
  ['no signature', { signature: '' }],
  ['another secret\'s signature', { signature: sign(JSON.stringify(UPDATED), undefined, 'whsec_someone_else') }],
  ['a signature over 5 minutes old', { signature: sign(JSON.stringify(UPDATED), Math.floor(Date.now() / 1000) - 600) }],
]) {
  reset()
  r = await post(UPDATED, opts)
  log(`${what}: 400, and nothing read or written`, r.status === 400 && calls.stripe.length === 0 && calls.rpc.length === 0, JSON.stringify(r.body))
}
reset()
const signedBody = JSON.stringify(UPDATED)
r = await post(null, { raw: signedBody.replace('sub_1', 'sub_9'), signature: sign(signedBody) })
log('a body changed after Stripe signed it: 400, nothing read', r.status === 400 && calls.stripe.length === 0 && calls.rpc.length === 0)
reset()
r = await post(null, { raw: 'not json' })
log('a signed body that isn\'t JSON: 400', r.status === 400 && calls.rpc.length === 0)

reset()
r = await post(ev('customer.created', { id: 'cus_1' }, Math.floor(Date.now() / 1000)))
log('an event it doesn\'t listen to: 200, left alone', r.status === 200 && r.body.ignored === 'not listened to' && calls.stripe.length === 0 && calls.rpc.length === 0)
reset()
r = await post(ev('checkout.session.completed', { mode: 'payment', subscription: null }, Math.floor(Date.now() / 1000)))
log('a Checkout that isn\'t a subscription: 200, left alone', r.status === 200 && r.body.ignored === 'no subscription' && calls.rpc.length === 0)

reset()
r = await post(ev('invoice.payment_failed', { parent: { subscription_details: { subscription: 'sub_1' } } }, Math.floor(Date.now() / 1000)))
log('a declined invoice in the newer shape reaches its subscription, past due from the event',
  r.status === 200 && calls.stripe[0]?.url.endsWith('/sub_1') && calls.rpc[0]?.args.p_past_due_since !== null)

for (const outcome of ['duplicate', 'older', 'other_subscription', 'unknown_team']) {
  reset()
  server.outcome = { outcome }
  r = await post(UPDATED)
  log(`apply_billing() keeping it as ${outcome}: still 200, so Stripe stops sending it`, r.status === 200 && r.body.outcome === outcome)
}
log('…the ones that need a person are logged loudly', quiet.warn.some(w => /needs a look/.test(w) && /unknown_team/.test(w)))
server.outcome = { outcome: 'applied', is_pro: true, unknown_packs: ['old_pack'] }
reset()
await post(UPDATED)
log('…and so is a pack it doesn\'t know', quiet.warn.some(w => /old_pack/.test(w)))
server.outcome = { outcome: 'applied', is_pro: true, unknown_packs: [] }

reset()
server.stripeDown = true
r = await post(UPDATED)
log('Stripe unreachable: 500, so Stripe sends it again, and nothing written', r.status === 500 && calls.rpc.length === 0)
server.stripeDown = false
reset()
server.stripeStatus = 404
r = await post(UPDATED)
log('Stripe refusing the read: 500, nothing written', r.status === 500 && calls.rpc.length === 0)
server.stripeStatus = 200
reset()
server.rpcError = { code: '42501', message: 'permission denied for function apply_billing' }
r = await post(UPDATED)
log('the database refusing: 500, so Stripe sends it again', r.status === 500 && quiet.error.some(e => /apply_billing failed/.test(e)))
server.rpcError = null

reset()
r = await handler(new Request('https://x.supabase.co/functions/v1/stripe-webhook', { method: 'GET' }))
log('only POST', r.status === 405)
reset()
delete env.STRIPE_WEBHOOK_SECRET
r = await post(UPDATED)
log('with no signing secret set: 500, and nothing read', r.status === 500 && calls.stripe.length === 0 && calls.rpc.length === 0)
env.STRIPE_WEBHOOK_SECRET = SECRET

log('no secret ever appears in what it logs or answers',
  ![...quiet.warn, ...quiet.error].some(l => /sk_test_key|whsec_test_secret|service-key/.test(l)))
