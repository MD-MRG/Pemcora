/**
 * What scripts/stripe-setup.mjs makes in Stripe and checks there (build plan
 * E1e, docs/editions/stripe.md). Pure: it's handed a `stripe(path, form?)`
 * function, so tests/stripe-setup.mjs runs it against stand-ins.
 *
 * The catalogue comes from the pack registry, so a new pack gets its price the
 * next time this runs. Prices: D1 (Pro $29 a seat a month, a pack $15 a team a
 * month), in AUD, "inclusive" for tax so registering for GST later only
 * attaches a rate (M.D., 9 November).
 *
 * In live Stripe, a pack still marked `proposed` (its lists not yet checked by a
 * licensed electrician) gets no price. The app doesn't offer those packs, but
 * the billing function sells whatever has a price, so a request made by hand
 * could buy one (found in the test-mode run, 28 December). In test mode they're
 * made as before, for testing.
 */
import { PACKS } from '../src/data/packs/index.js'

export const CURRENCY = 'aud'
export const PRO_CENTS = 2900
export const PACK_CENTS = 1500
export const WEBHOOK_URL = 'https://ygqcmlzanegqjmpbkbwc.supabase.co/functions/v1/stripe-webhook'
export const WEBHOOK_EVENTS = [
  'checkout.session.completed',
  'customer.subscription.created',
  'customer.subscription.updated',
  'customer.subscription.deleted',
  'invoice.payment_failed',
  'invoice.paid',
]

/** Every price Pemcora sells: the ones the billing function and the webhook look for. */
export function catalogue(packs = PACKS) {
  return [
    { key: 'pro_seat_monthly', name: 'Pemcora Pro', unitLabel: 'seat', cents: PRO_CENTS, description: 'Unlimited inspections, photos, your logo on reports and re-check reminders. Per person in the team.' },
    ...packs
      .filter(p => p.id !== 'core')
      .map(p => ({ key: `pack_${p.id}_monthly`, name: `${p.label} (pack)`, unitLabel: null, cents: PACK_CENTS, description: `Adds ${p.label} to a Pemcora team.`, proposed: Boolean(p.proposed) })),
  ]
}

/** What's wrong with a price Stripe has under a lookup key, if anything. */
export function priceProblems(price, want) {
  const problems = []
  if (price.unit_amount !== want.cents) problems.push(`costs ${price.unit_amount} cents, not ${want.cents}`)
  if (price.currency !== CURRENCY) problems.push(`is in ${price.currency}, not ${CURRENCY}`)
  if (price.recurring?.interval !== 'month' || (price.recurring?.interval_count ?? 1) !== 1) problems.push('isn’t monthly')
  if (price.tax_behavior !== 'inclusive') problems.push(`has tax behaviour "${price.tax_behavior}", not "inclusive"`)
  if (!price.active) problems.push('is archived')
  return problems
}

/**
 * Makes what's missing from the catalogue, and reports what's there. Never
 * changes or archives a price Stripe already has: a wrong one is reported for
 * M.D. to fix by hand, since changing a live price is a business decision.
 * With `make: false`, only checks. With `live: true`, a proposed pack is left out,
 * and one that's on sale already is reported.
 */
export async function setUpCatalogue(stripe, { make = true, live = false, packs } = {}) {
  const lines = []
  let ok = true
  for (const want of catalogue(packs)) {
    const found = await stripe(`prices?active=true&lookup_keys[]=${encodeURIComponent(want.key)}&expand[]=data.product`)
    const price = found?.data?.[0]
    if (live && want.proposed) {
      if (price) {
        ok = false
        lines.push(`✗ ${want.key}: on sale, but a licensed electrician hasn’t checked its lists yet. Archive the price in Stripe.`)
      } else {
        lines.push(`– ${want.key}: left out, since a licensed electrician hasn’t checked its lists yet.`)
      }
      continue
    }
    if (price) {
      const problems = priceProblems(price, want)
      if (problems.length) {
        ok = false
        lines.push(`✗ ${want.key}: ${problems.join('; ')}. Fix it by hand in Stripe (see stripe.md).`)
      } else {
        lines.push(`✓ ${want.key}: ${want.name}, ${(want.cents / 100).toFixed(2)} ${CURRENCY.toUpperCase()} a month`)
      }
      continue
    }
    if (!make) {
      ok = false
      lines.push(`✗ ${want.key}: not in Stripe yet. Run this without --check to make it.`)
      continue
    }
    const product = await stripe('products', {
      name: want.name,
      description: want.description,
      'metadata[pemcora_key]': want.key,
      ...(want.unitLabel ? { unit_label: want.unitLabel } : {}),
    })
    await stripe('prices', {
      product: product.id,
      unit_amount: String(want.cents),
      currency: CURRENCY,
      'recurring[interval]': 'month',
      tax_behavior: 'inclusive',
      lookup_key: want.key,
      nickname: `${want.name}, monthly`,
    })
    lines.push(`+ ${want.key}: made ${want.name}, ${(want.cents / 100).toFixed(2)} ${CURRENCY.toUpperCase()} a month`)
  }
  return { ok, lines }
}

/** The settings M.D. makes by hand in the dashboard, checked as far as Stripe's API shows them. */
export async function checkSettings(stripe) {
  const lines = []
  let ok = true
  const bad = line => {
    ok = false
    lines.push(`✗ ${line}`)
  }

  const account = await stripe('account')
  if (account?.country !== 'AU') bad(`The Stripe account is in ${account?.country ?? '?'}, not Australia.`)
  else lines.push('✓ Account in Australia')
  if (account?.default_currency !== CURRENCY) bad(`The account's currency is ${account?.default_currency ?? '?'}, not AUD.`)
  else lines.push('✓ Currency AUD')

  const portal = (await stripe('billing_portal/configurations?is_default=true&active=true'))?.data?.[0]
  if (!portal) {
    bad('No customer portal saved yet: Settings → Billing → Customer portal, then Save.')
  } else {
    const before = lines.length
    const f = portal.features ?? {}
    if (!f.payment_method_update?.enabled) bad('Customer portal: turn on Payment methods.')
    if (!f.invoice_history?.enabled) bad('Customer portal: turn on Invoice history.')
    if (!f.subscription_cancel?.enabled || f.subscription_cancel?.mode !== 'at_period_end') {
      bad('Customer portal: Cancel subscription on, cancelling at the end of the billing period.')
    }
    // Seats change in Pemcora, charged at once, after the owner picks who loses
    // a seat (E6d, M.D.'s note in 2.7): the portal changes no quantities.
    const update = f.subscription_update ?? {}
    const allowed = update.enabled ? update.default_allowed_updates ?? [] : []
    if (allowed.includes('quantity')) {
      bad('Customer portal: Update quantities should be off (seats change in Pemcora, in Plan and billing).')
    }
    if (allowed.includes('price')) {
      bad('Customer portal: Switch plan should be off (Pro and packs are bought through the app).')
    }
    if (f.subscription_pause?.enabled) {
      bad('Customer portal: Pause subscription should be off.')
    }
    if (lines.length === before) lines.push('✓ Customer portal')
  }

  const hooks = (await stripe('webhook_endpoints?limit=100'))?.data ?? []
  const hook = hooks.find(h => h.url === WEBHOOK_URL)
  if (!hook) bad(`No webhook endpoint for ${WEBHOOK_URL} yet.`)
  else {
    const events = hook.enabled_events ?? []
    const missing = events.includes('*') ? [] : WEBHOOK_EVENTS.filter(e => !events.includes(e))
    if (hook.status !== 'enabled') bad('The webhook endpoint is disabled.')
    else if (missing.length) bad(`The webhook endpoint doesn't send: ${missing.join(', ')}.`)
    else lines.push('✓ Webhook endpoint, with its six events')
  }

  lines.push('? Retries (Billing → Revenue recovery → Retries) can’t be read through the API: check them by eye (stripe.md step 5).')
  // A seat or pack added later is refused if its payment fails at once (E6d);
  // a direct debit fails days later, after it's been added (E6j, T1).
  lines.push('? Payment methods (Settings → Payments → Payment methods): only Cards on, BECS Direct Debit off. Check by eye (stripe.md step 1).')
  return { ok, lines }
}

/** Whether a key is for live Stripe. Read from the key itself: --live only allows one. */
export const isLiveKey = key => /^(sk|rk)_live_/.test(key ?? '')

/** Live keys only when asked for: everything starts in test mode. */
export function keyProblem(key, { live = false } = {}) {
  if (!/^(sk|rk)_(test|live)_/.test(key ?? '')) return 'That doesn’t look like a Stripe secret key (sk_test_… or rk_test_…).'
  if (/_live_/.test(key) && !live) return 'That’s a live key. Use the test key until E6, or pass --live on purpose.'
  return null
}

/** Stripe takes form bodies, nested keys in brackets. */
export const encodeForm = form =>
  Object.entries(form)
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
    .join('&')

/** A `stripe(path, form?)` over fetch: GET without a form, POST with one. Throws Stripe's own message. */
export function stripeClient(key, fetchImpl = fetch) {
  return async (path, form) => {
    const res = await fetchImpl(`https://api.stripe.com/v1/${path}`, {
      method: form ? 'POST' : 'GET',
      headers: { Authorization: `Bearer ${key}`, ...(form ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}) },
      ...(form ? { body: encodeForm(form) } : {}),
    })
    const data = await res.json().catch(() => null)
    if (!res.ok) throw new Error(`Stripe said no (${res.status}): ${data?.error?.message ?? 'no reason given'}`)
    return data
  }
}
