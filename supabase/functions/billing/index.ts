/**
 * billing — Stripe Checkout, the customer portal, and the prices (build plan
 * E1c). docs/editions/stripe.md explains the whole flow.
 *
 *   { action: 'prices' }                                     anyone signed in
 *   { action: 'checkout', teamId, seats, packs, appUrl }     owners and admins
 *   { action: 'portal', teamId, appUrl }                     owners and admins
 *
 * prices    What Pro and each pack cost, read from Stripe by lookup key, so a
 *           price is written in one place only. Anyone signed in: the sign-up
 *           screen shows them before there's a team.
 * checkout  A Stripe Checkout page for Pro (seats) and add-on packs, or, for a
 *           team already on a live subscription, the packs added to it (charged
 *           pro rata on the next invoice). checkout.js holds the rules.
 * portal    A Stripe customer portal page: card, seats, invoices, cancelling at
 *           the end of the period.
 *
 * Everything runs as the caller, with their own login: is_team_admin() decides
 * who may buy or manage (D9), and RLS decides what of the team they can read.
 * Nothing is written to the database here: the webhook (E1b) does that, from
 * Stripe's signed events. No tax is added: Pemcora isn't registered for GST.
 *
 * Deploy with `supabase functions deploy billing` (the platform's login check
 * stays on). Secret: STRIPE_SECRET_KEY, never in the app or the build.
 * INVITE_APP_URL is where Checkout and the portal send people back to, as for
 * invitations.
 */
import { createClient } from 'jsr:@supabase/supabase-js@2'
import { appBaseUrl, json, preflight } from '../_shared/cors.ts'
import { PRO_SEAT_KEY, checkoutForm, decide, encodeForm, packKey, priceQuery, readPrices } from './checkout.js'

type Body = { action?: string; teamId?: string; seats?: number | null; packs?: string[]; appUrl?: string }

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

async function stripe(key: string, path: string, opts: { form?: Record<string, string>; query?: string; idempotency?: string } = {}) {
  const version = Deno.env.get('STRIPE_API_VERSION')
  const res = await fetch(`https://api.stripe.com/v1/${path}${opts.query ? `?${opts.query}` : ''}`, {
    method: opts.form ? 'POST' : 'GET',
    headers: {
      Authorization: `Bearer ${key}`,
      ...(opts.form ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
      ...(opts.idempotency ? { 'Idempotency-Key': opts.idempotency } : {}),
      ...(version ? { 'Stripe-Version': version } : {}),
    },
    ...(opts.form ? { body: encodeForm(opts.form) } : {}),
  })
  const data = await res.json().catch(() => null)
  return { ok: res.ok, status: res.status, data }
}

const stripeRefused = (what: string, r: { status: number; data: { error?: { message?: string } } | null }) => {
  console.error('[billing] Stripe refused', what, r.status, r.data?.error?.message ?? '')
  return json({ error: 'Stripe couldn’t do that just now. Try again in a moment.', code: 'stripe' }, 502)
}

Deno.serve(async req => {
  const pre = preflight(req)
  if (pre) return pre
  if (req.method !== 'POST') return json({ error: 'Expected POST' }, 405)

  const authorization = req.headers.get('Authorization')
  if (!authorization) return json({ error: 'Not authenticated' }, 401)

  let body: Body
  try {
    body = await req.json()
  } catch {
    return json({ error: 'Expected a JSON body' }, 400)
  }

  const key = Deno.env.get('STRIPE_SECRET_KEY')
  if (!key) {
    console.error('[billing] STRIPE_SECRET_KEY is not set')
    return json({ error: 'Billing isn’t set up yet.', code: 'not_set_up' }, 503)
  }

  const caller = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_ANON_KEY')!, {
    global: { headers: { Authorization: authorization } },
  })

  // ── Prices ────────────────────────────────────────────────────────────────
  if (body.action === 'prices') {
    const { data: packs, error } = await caller.from('packs').select('id')
    if (error) return json({ error: error.message }, 400)
    const keys = [PRO_SEAT_KEY, ...(packs ?? []).map((p: { id: string }) => p.id).filter((id: string) => id !== 'core').map(packKey)]
    const r = await stripe(key, 'prices', { query: priceQuery(keys) })
    if (!r.ok) return stripeRefused('prices', r)
    return json(readPrices(r.data).shown)
  }

  if (body.action !== 'checkout' && body.action !== 'portal') {
    return json({ error: "Expected action 'prices', 'checkout' or 'portal'" }, 400)
  }
  const teamId = String(body.teamId ?? '')
  if (!UUID.test(teamId)) return json({ error: 'Which team?', code: 'bad_team' }, 400)

  // Owners and admins only (D9), as the database decides it.
  const { data: admin } = await caller.rpc('is_team_admin', { _team_id: teamId })
  if (admin !== true) return json({ error: 'Only the team’s owners and admins can manage billing.', code: 'not_admin' }, 403)

  const base = appBaseUrl(req, body.appUrl)
  if (!base) return json({ error: 'Set INVITE_APP_URL on this function so it knows where to send people back to.' }, 400)

  const { data: sub } = await caller
    .from('subscriptions')
    .select('comped, stripe_customer_id, stripe_subscription_id')
    .eq('team_id', teamId)
    .maybeSingle()

  // ── The customer portal ───────────────────────────────────────────────────
  if (body.action === 'portal') {
    if (!sub?.stripe_customer_id) {
      return json({ error: 'This team hasn’t paid for anything yet, so there’s nothing to manage.', code: 'no_customer' }, 400)
    }
    const r = await stripe(key, 'billing_portal/sessions', { form: { customer: sub.stripe_customer_id, return_url: base } })
    if (!r.ok) return stripeRefused('portal', r)
    return json({ url: r.data.url })
  }

  // ── Checkout, or packs added to the subscription the team has ─────────────
  const [{ data: team }, { data: held }, { data: who }] = await Promise.all([
    caller.from('teams').select('account_type').eq('id', teamId).maybeSingle(),
    caller.from('team_packs').select('pack_id').eq('team_id', teamId),
    caller.auth.getUser(),
  ])
  if (!team) return json({ error: 'Which team?', code: 'bad_team' }, 400)

  const wanted = Array.isArray(body.packs) ? body.packs : []
  const keys = [PRO_SEAT_KEY, ...wanted.filter(p => typeof p === 'string').map(packKey)]
  const listed = await stripe(key, 'prices', { query: priceQuery(keys) })
  if (!listed.ok) return stripeRefused('prices', listed)

  const plan = decide({
    team: { accountType: team.account_type, comped: Boolean(sub?.comped), subscriptionId: sub?.stripe_subscription_id ?? null },
    held: (held ?? []).map((h: { pack_id: string }) => h.pack_id),
    request: { seats: body.seats ?? null, packs: wanted },
    prices: readPrices(listed.data).ids,
  })
  if ('error' in plan) return json(plan, 400)

  if (plan.kind === 'add') {
    for (const price of plan.prices) {
      // The same pack twice in the same minute, from a double tap, is added once.
      // Only for a minute: a pack dropped and added again later is a new purchase.
      const r = await stripe(key, 'subscription_items', {
        form: { subscription: sub!.stripe_subscription_id, price, quantity: '1', proration_behavior: 'create_prorations' },
        idempotency: `add-${sub!.stripe_subscription_id}-${price}-${Math.floor(Date.now() / 60000)}`,
      })
      if (!r.ok) return stripeRefused('adding a pack', r)
    }
    return json({ added: wanted })
  }

  const r = await stripe(key, 'checkout/sessions', {
    form: checkoutForm({ teamId, lines: plan.lines, customerId: sub?.stripe_customer_id ?? null, email: who?.user?.email ?? null, base }),
  })
  if (!r.ok) return stripeRefused('checkout', r)
  return json({ url: r.data.url })
})
