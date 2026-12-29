/**
 * Step E1e: scripts/stripe-setup.mjs, the setup M.D. runs once against Stripe.
 *
 * In Node, against a stand-in Stripe: nothing here reaches Stripe.
 *
 *   node tests/stripe-setup.mjs
 *
 * What it holds the script to:
 *   - the catalogue is Pro and every pack but core, at D1's prices, from the
 *     pack registry, with the lookup keys the billing function and the webhook
 *     look for
 *   - a price is made AUD, monthly, tax-inclusive, under its lookup key, and
 *     only when missing; one already there is never changed, and a wrong one is
 *     reported
 *   - --check makes nothing
 *   - the dashboard settings are checked: account in Australia and AUD, the
 *     customer portal (card, invoices, cancel at period end, no seat changes,
 *     no plan switching, no pausing: E6d), the webhook endpoint with its six events
 *   - a live key is refused unless asked for
 *   - with a live key, a pack an electrician hasn't checked (`proposed`) is left
 *     out, and reported if it's on sale already
 */
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const log = (k, v, extra = '') => console.log(`${v ? 'PASS' : 'FAIL'}  ${k}${extra ? ' — ' + extra : ''}`)
const L = await import('../scripts/stripe-setup-lib.mjs')
const { PACKS } = await import('../src/data/packs/index.js')

const cat = L.catalogue()
log('the catalogue is Pro and every pack but core', cat.length === PACKS.length && cat[0].key === 'pro_seat_monthly' && !cat.some(c => c.key.includes('core')))
log('…at D1\'s prices: $29 a seat, $15 a pack', cat[0].cents === 2900 && cat[0].unitLabel === 'seat' && cat.slice(1).every(c => c.cents === 1500))
log('…under the lookup keys the functions look for', cat.slice(1).every(c => /^pack_[a-z0-9_]+_monthly$/.test(c.key))
  && readFileSync(new URL('../supabase/functions/billing/checkout.js', import.meta.url), 'utf8').includes("export const PRO_SEAT_KEY = 'pro_seat_monthly'")
  && readFileSync(new URL('../supabase/functions/stripe-webhook/billing-args.js', import.meta.url), 'utf8').includes("export const PRO_SEAT_KEY = 'pro_seat_monthly'"))
log('…the webhook URL and events match what stripe.md and the webhook say',
  L.WEBHOOK_URL === 'https://ygqcmlzanegqjmpbkbwc.supabase.co/functions/v1/stripe-webhook' && L.WEBHOOK_EVENTS.length === 6)

const GOOD = { unit_amount: 2900, currency: 'aud', recurring: { interval: 'month', interval_count: 1 }, tax_behavior: 'inclusive', active: true }
log('a right price has no problems', L.priceProblems(GOOD, { cents: 2900 }).length === 0)
log('…a wrong amount, currency, period, tax behaviour or an archived one is reported',
  L.priceProblems({ ...GOOD, unit_amount: 3900 }, { cents: 2900 }).length === 1
  && L.priceProblems({ ...GOOD, currency: 'usd' }, { cents: 2900 }).length === 1
  && L.priceProblems({ ...GOOD, recurring: { interval: 'year' } }, { cents: 2900 }).length === 1
  && L.priceProblems({ ...GOOD, tax_behavior: 'exclusive' }, { cents: 2900 }).length === 1
  && L.priceProblems({ ...GOOD, tax_behavior: 'unspecified' }, { cents: 2900 }).length === 1
  && L.priceProblems({ ...GOOD, active: false }, { cents: 2900 }).length === 1)

// A stand-in Stripe: prices by lookup key, and every call kept.
function fakeStripe({ prices = {}, account = { country: 'AU', default_currency: 'aud' }, portal = null, hooks = [] } = {}) {
  const calls = []
  let n = 0
  const stripe = async (path, form) => {
    calls.push({ path, form })
    if (path.startsWith('prices?')) {
      const key = decodeURIComponent(/lookup_keys\[\]=([^&]+)/.exec(path)?.[1] ?? '')
      return { data: prices[key] ? [prices[key]] : [] }
    }
    if (path === 'products' && form) return { id: `prod_${++n}` }
    if (path === 'prices' && form) return { id: `price_${n}` }
    if (path === 'account') return account
    if (path.startsWith('billing_portal/configurations')) return { data: portal ? [portal] : [] }
    if (path.startsWith('webhook_endpoints')) return { data: hooks }
    throw new Error(`unexpected ${path}`)
  }
  return { stripe, calls }
}

let f = fakeStripe()
let r = await L.setUpCatalogue(f.stripe)
const made = f.calls.filter(c => c.path === 'prices' && c.form)
log('with nothing in Stripe, every price is made', r.ok && made.length === cat.length && r.lines.every(l => l.startsWith('+ ')))
const proPrice = made[0].form
log('…AUD, monthly, tax-inclusive, under its lookup key, on its product',
  proPrice.currency === 'aud' && proPrice['recurring[interval]'] === 'month' && proPrice.tax_behavior === 'inclusive' && proPrice.lookup_key === 'pro_seat_monthly'
  && proPrice.unit_amount === '2900' && proPrice.product === 'prod_1')
const proProduct = f.calls.find(c => c.path === 'products' && c.form)?.form
log('…Pro sold by the seat, each product marked as Pemcora\'s', proProduct?.unit_label === 'seat' && proProduct?.['metadata[pemcora_key]'] === 'pro_seat_monthly' && proProduct?.name === 'Pemcora Pro')
log('…and a pack\'s price is $15', made.slice(1).every(c => c.form.unit_amount === '1500' && c.form.tax_behavior === 'inclusive'))

const all = Object.fromEntries(cat.map(c => [c.key, { ...GOOD, unit_amount: c.cents }]))
f = fakeStripe({ prices: all })
r = await L.setUpCatalogue(f.stripe)
log('with everything there, nothing is made or changed', r.ok && !f.calls.some(c => c.form) && r.lines.every(l => l.startsWith('✓ ')))

f = fakeStripe({ prices: { ...all, pro_seat_monthly: { ...GOOD, tax_behavior: 'exclusive' } } })
r = await L.setUpCatalogue(f.stripe)
log('a wrong price is reported, not changed', !r.ok && /pro_seat_monthly: has tax behaviour "exclusive"/.test(r.lines[0]) && !f.calls.some(c => c.form))

f = fakeStripe()
r = await L.setUpCatalogue(f.stripe, { make: false })
log('--check makes nothing, and says what\'s missing', !r.ok && !f.calls.some(c => c.form) && /not in Stripe yet/.test(r.lines[0]))

// ── Packs an electrician hasn't checked, in live Stripe ─────────────────────
const SOME = [
  { id: 'core', label: 'Core' },
  { id: 'ready', label: 'Ready' },
  { id: 'draft', label: 'Draft', proposed: true },
]
const madeKeys = fake => fake.calls.filter(c => c.path === 'prices' && c.form).map(c => c.form.lookup_key).join()
f = fakeStripe()
r = await L.setUpCatalogue(f.stripe, { live: true, packs: SOME })
log('live: a proposed pack gets no price and no product, and Pro and a checked pack do',
  madeKeys(f) === 'pro_seat_monthly,pack_ready_monthly' && f.calls.filter(c => c.path === 'products').length === 2, madeKeys(f))
log('…said as left out, which isn\'t a fault', r.ok && r.lines.some(l => /^– pack_draft_monthly: left out/.test(l)), r.lines.at(-1))
f = fakeStripe()
await L.setUpCatalogue(f.stripe, { packs: SOME })
log('in test mode it\'s made, for testing', madeKeys(f) === 'pro_seat_monthly,pack_ready_monthly,pack_draft_monthly', madeKeys(f))
const SOLD = { pro_seat_monthly: GOOD, pack_ready_monthly: { ...GOOD, unit_amount: 1500 }, pack_draft_monthly: { ...GOOD, unit_amount: 1500 } }
for (const make of [true, false]) {
  f = fakeStripe({ prices: SOLD })
  r = await L.setUpCatalogue(f.stripe, { live: true, make, packs: SOME })
  log(`live${make ? '' : ', --check'}: a proposed pack already on sale is reported, not changed`,
    !r.ok && r.lines.some(l => /^✗ pack_draft_monthly: on sale/.test(l)) && !f.calls.some(c => c.form))
}
f = fakeStripe({ prices: { pro_seat_monthly: GOOD, pack_ready_monthly: { ...GOOD, unit_amount: 1500 } } })
r = await L.setUpCatalogue(f.stripe, { live: true, make: false, packs: SOME })
log('live, --check: a proposed pack that isn\'t on sale passes', r.ok && r.lines.some(l => /^– pack_draft_monthly/.test(l)))
log('a live key is told from the key itself', L.isLiveKey('sk_live_abc') && L.isLiveKey('rk_live_abc') && !L.isLiveKey('sk_test_abc') && !L.isLiveKey('') && !L.isLiveKey(undefined))

// The script itself, with a made-up key and a stand-in for fetch, so nothing reaches Stripe.
const STAND_IN = `data:text/javascript,${encodeURIComponent(`
  globalThis.fetch = async (url, init) => {
    if (init?.method === 'POST') console.log('MADE ' + url.split('/v1/')[1] + ' ' + init.body)
    return new Response(JSON.stringify({ id: 'x', data: [] }))
  }`)}`
const runScript = (key, ...flags) => {
  const p = spawnSync(process.execPath, ['--import', STAND_IN, fileURLToPath(new URL('../scripts/stripe-setup.mjs', import.meta.url)), ...flags],
    { env: { ...process.env, STRIPE_SECRET_KEY: key }, encoding: 'utf8', timeout: 30000 })
  return { out: p.stdout + p.stderr, keys: [...p.stdout.matchAll(/^MADE prices .*lookup_key=(\w+)/gm)].map(m => m[1]) }
}
const checkedKeys = cat.filter(c => !c.proposed).map(c => c.key).join()
const live = runScript('sk_live_made_up', '--live')
log('the script, with a live key: prices for Pro and the checked packs only',
  live.keys.join() === checkedKeys && cat.filter(c => c.proposed).every(c => live.out.includes(`– ${c.key}: left out`)), live.keys.join())
log('…with a test key, even with --live: every price, as before', runScript('sk_test_made_up', '--live').keys.length === cat.length && runScript('sk_test_made_up').keys.length === cat.length)

// ── The settings made by hand ───────────────────────────────────────────────
const PORTAL = {
  features: {
    payment_method_update: { enabled: true },
    invoice_history: { enabled: true },
    subscription_cancel: { enabled: true, mode: 'at_period_end' },
    // Seats change in Pemcora (E6d): the portal updates nothing on a subscription.
    subscription_update: { enabled: false, default_allowed_updates: [], products: [] },
    subscription_pause: { enabled: false },
  },
}
const HOOK = { url: L.WEBHOOK_URL, status: 'enabled', enabled_events: L.WEBHOOK_EVENTS }
const PRO = { pro_seat_monthly: { ...GOOD, product: 'prod_pro' } }
f = fakeStripe({ prices: PRO, portal: PORTAL, hooks: [HOOK] })
r = await L.checkSettings(f.stripe)
log('everything set by hand: all ticked, and retries left to check by eye', r.ok && r.lines.filter(l => l.startsWith('✓')).length === 4 && r.lines.some(l => /Retries/.test(l)))
log('…and payment methods too: cards only, no direct debit (E6j, T1)',
  r.lines.some(l => l.startsWith('?') && /Payment methods/.test(l) && /Cards/.test(l) && /BECS Direct Debit off/.test(l)))
log('…without making anything', !f.calls.some(c => c.form))

const broken = async (opts, pattern, what) => {
  const fake = fakeStripe({ prices: PRO, portal: PORTAL, hooks: [HOOK], ...opts })
  const res = await L.checkSettings(fake.stripe)
  log(what, !res.ok && res.lines.some(l => l.startsWith('✗') && pattern.test(l)), res.lines.filter(l => l.startsWith('✗')).join(' | '))
}
await broken({ account: { country: 'US', default_currency: 'aud' } }, /not Australia/, 'an account outside Australia is reported')
await broken({ account: { country: 'AU', default_currency: 'usd' } }, /not AUD/, 'a currency other than AUD is reported')
await broken({ portal: null }, /No customer portal saved/, 'no customer portal is reported')
await broken({ portal: { features: { ...PORTAL.features, subscription_cancel: { enabled: true, mode: 'immediately' } } } }, /end of the billing period/, 'cancelling straight away is reported')
await broken({ portal: { features: { ...PORTAL.features, subscription_update: { enabled: true, default_allowed_updates: ['quantity'], products: [{ product: 'prod_pro' }] } } } }, /Update quantities should be off/, 'E6d (H1): seats changeable in the portal are reported (they change in Pemcora)')
await broken({ portal: { features: { ...PORTAL.features, subscription_update: { enabled: true, default_allowed_updates: ['quantity'], products: [{ product: 'prod_other' }] } } } }, /Update quantities should be off/, 'E6d (H1): …on any product')
await broken({ portal: { features: { ...PORTAL.features, subscription_update: { enabled: true, default_allowed_updates: ['quantity', 'price'], products: [{ product: 'prod_pro' }] } } } }, /Switch plan should be off/, 'switching plans in the portal is reported')
await broken({ portal: { features: { ...PORTAL.features, subscription_pause: { enabled: true } } } }, /Pause subscription should be off/, 'E6d (S1): pausing in the portal is reported')
f = fakeStripe({ prices: PRO, portal: { features: { ...PORTAL.features, subscription_update: { enabled: false, default_allowed_updates: ['quantity'], products: [] } } }, hooks: [HOOK] })
log('E6d: subscription updates switched off as a whole pass, whatever was ticked under them', (await L.checkSettings(f.stripe)).ok)
f = fakeStripe({ prices: PRO, portal: { features: { ...PORTAL.features, subscription_pause: undefined } }, hooks: [HOOK] })
log('E6d: a portal that doesn\'t mention pausing passes', (await L.checkSettings(f.stripe)).ok)
await broken({ portal: { features: { ...PORTAL.features, payment_method_update: { enabled: false } } } }, /Payment methods/, 'no card updates in the portal is reported')
await broken({ hooks: [] }, /No webhook endpoint/, 'no webhook endpoint is reported')
await broken({ hooks: [{ ...HOOK, url: 'https://example.test/hook' }] }, /No webhook endpoint/, 'one at another address doesn\'t count')
await broken({ hooks: [{ ...HOOK, enabled_events: L.WEBHOOK_EVENTS.slice(0, 4) }] }, /doesn't send: invoice.payment_failed, invoice.paid/, 'a missing event is named')
await broken({ hooks: [{ ...HOOK, status: 'disabled' }] }, /disabled/, 'a disabled endpoint is reported')
f = fakeStripe({ prices: PRO, portal: PORTAL, hooks: [{ ...HOOK, enabled_events: ['*'] }] })
log('an endpoint sending every event will do', (await L.checkSettings(f.stripe)).ok)

// ── Keys, and talking to Stripe ─────────────────────────────────────────────
log('a test key is fine', L.keyProblem('sk_test_abc') === null && L.keyProblem('rk_test_abc') === null)
log('a live key is refused unless asked for', /live key/.test(L.keyProblem('sk_live_abc')) && L.keyProblem('sk_live_abc', { live: true }) === null)
log('anything else isn\'t a key', /doesn’t look like/.test(L.keyProblem('pk_test_abc')) && /doesn’t look like/.test(L.keyProblem('')))

const sent = []
const client = L.stripeClient('sk_test_abc', async (url, init) => {
  sent.push({ url, init })
  return url.includes('fail') ? new Response(JSON.stringify({ error: { message: 'No such thing' } }), { status: 404 }) : new Response('{"id":"x"}')
})
await client('prices', { lookup_key: 'pro_seat_monthly', 'recurring[interval]': 'month' })
log('a POST is a form, with the key', sent[0].url === 'https://api.stripe.com/v1/prices' && sent[0].init.method === 'POST' && sent[0].init.headers.Authorization === 'Bearer sk_test_abc'
  && sent[0].init.body === 'lookup_key=pro_seat_monthly&recurring%5Binterval%5D=month')
await client('account')
log('a read is a GET', sent[1].init.method === 'GET' && !sent[1].init.body)
let said = ''
try {
  await client('fail')
} catch (e) {
  said = e.message
}
log('Stripe\'s refusal is said in its own words, and the key isn\'t', /Stripe said no \(404\): No such thing/.test(said) && !said.includes('sk_test'))

const SCRIPT = readFileSync(new URL('../scripts/stripe-setup.mjs', import.meta.url), 'utf8')
log('the script never writes the key anywhere', !/writeFile|appendFile|localStorage/.test(SCRIPT))
