/**
 * billing — Stripe Checkout, the customer portal, seats, and the prices (build
 * plan E1c and E6d). docs/editions/stripe.md explains the whole flow.
 *
 *   { action: 'prices' }                                     anyone signed in
 *   { action: 'checkout', teamId, seats, packs, appUrl }     owners and admins
 *   { action: 'seats', teamId, seats }                       owners and admins
 *   { action: 'portal', teamId, appUrl }                     owners and admins
 *
 * prices    What Pro and each pack cost, read from Stripe by lookup key, so a
 *           price is written in one place only. Anyone signed in: the sign-up
 *           screen shows them before there's a team. Kept for 5 minutes.
 * checkout  A Stripe Checkout page for Pro (seats) and add-on packs, or, for a
 *           team already on a live subscription, the packs added to it,
 *           charged at once and only if the card pays (E6d). checkout.js holds
 *           the rules.
 * seats     The number of Pro seats on the subscription (E6d): more is charged
 *           at once, and only if the card pays; fewer goes no lower than the
 *           people holding seats, and is credited on the next invoice. Seats
 *           no longer change in the customer portal (M.D.'s note in 2.7).
 * portal    A Stripe customer portal page: card, invoices, cancelling at the
 *           end of the period.
 *
 * Everything runs as the caller, with their own login: is_team_admin() decides
 * who may buy or manage (D9), and RLS decides what of the team they can read.
 * Nothing is written to the database here: the webhook (E1b) does that, from
 * Stripe's signed events. No tax is added: Pemcora isn't registered for GST.
 *
 * Calls that reach Stripe are capped per team and per login, per minute
 * (limits.js), so one account can't use up Stripe's rate limit for everyone.
 *
 * Deploy with `supabase functions deploy billing` (the platform's login check
 * stays on). Secret: STRIPE_SECRET_KEY, never in the app or the build.
 * INVITE_APP_URL is where Checkout and the portal send people back to, as for
 * invitations.
 */
import { createClient } from 'jsr:@supabase/supabase-js@2'
import { appBaseUrl, json, preflight } from '../_shared/cors.ts'
import {
  PRO_SEAT_KEY, addPackForm, cardDeclined, checkoutForm, decide, decideSeats, encodeForm, openInvites, packKey,
  priceQuery, proItem, readPrices, seatsForm,
} from './checkout.js'
import { cache, limiter } from './limits.js'

type Body = { action?: string; teamId?: string; seats?: number | null; packs?: string[]; appUrl?: string }
type StripeAnswer = { ok: boolean; status: number; data: any }

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

// Per running copy of the function (limits.js says why that's enough).
const prices = cache(5 * 60_000)
const perTeam = limiter({ limit: 10, windowMs: 60_000 })
const perLogin = limiter({ limit: 30, windowMs: 60_000 })

async function stripe(key: string, path: string, opts: { form?: Record<string, string>; query?: string; idempotency?: string } = {}): Promise<StripeAnswer> {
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

const stripeRefused = (what: string, r: StripeAnswer) => {
  console.error('[billing] Stripe refused', what, r.status, r.data?.error?.message ?? '')
  if (cardDeclined(r)) {
    return json({ error: 'The card was declined, so nothing was added. Update the card in Manage billing, then try again.', code: 'card_declined' }, 402)
  }
  return json({ error: 'Stripe couldn’t do that just now. Try again in a moment.', code: 'stripe' }, 502)
}

const slowDown = () => json({ error: 'That’s a lot of tries in a minute. Wait a moment, then try again.', code: 'slow_down' }, 429)

/** Who's calling, for the per-login cap: the login's user id (the platform has checked the token). */
function loginOf(authorization: string) {
  try {
    const part = authorization.replace(/^Bearer\s+/i, '').split('.')[1] ?? ''
    const sub = JSON.parse(atob(part.replace(/-/g, '+').replace(/_/g, '/')))?.sub
    return typeof sub === 'string' && sub ? sub : 'unknown'
  } catch {
    return 'unknown'
  }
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

  if (!perLogin.allow(loginOf(authorization))) return slowDown()

  const caller = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_ANON_KEY')!, {
    global: { headers: { Authorization: authorization } },
  })

  // Pro and every pack, from Stripe at most once every 5 minutes.
  const priceList = async () => {
    const { data: packs, error } = await caller.from('packs').select('id')
    if (error) return { ok: false, status: 400, data: { error: { message: error.message } } } as StripeAnswer
    const keys = [PRO_SEAT_KEY, ...(packs ?? []).map((p: { id: string }) => p.id).filter((id: string) => id !== 'core').map(packKey)]
    return prices.get(keys.join(','), () => stripe(key, 'prices', { query: priceQuery(keys) }))
  }

  // ── Prices ────────────────────────────────────────────────────────────────
  if (body.action === 'prices') {
    const r = await priceList()
    if (!r.ok) return stripeRefused('prices', r)
    return json(readPrices(r.data).shown)
  }

  if (body.action !== 'checkout' && body.action !== 'portal' && body.action !== 'seats') {
    return json({ error: "Expected action 'prices', 'checkout', 'seats' or 'portal'" }, 400)
  }
  const teamId = String(body.teamId ?? '')
  if (!UUID.test(teamId)) return json({ error: 'Which team?', code: 'bad_team' }, 400)

  // Owners and admins only (D9), as the database decides it.
  const { data: admin } = await caller.rpc('is_team_admin', { _team_id: teamId })
  if (admin !== true) return json({ error: 'Only the team’s owners and admins can manage billing.', code: 'not_admin' }, 403)

  if (!perTeam.allow(teamId)) return slowDown()

  const { data: sub } = await caller
    .from('subscriptions')
    .select('comped, stripe_customer_id, stripe_subscription_id, status, paused_until')
    .eq('team_id', teamId)
    .maybeSingle()

  // ── The customer portal ───────────────────────────────────────────────────
  if (body.action === 'portal') {
    const base = appBaseUrl(req, body.appUrl)
    if (!base) return json({ error: 'Set INVITE_APP_URL on this function so it knows where to send people back to.' }, 400)
    if (!sub?.stripe_customer_id) {
      return json({ error: 'This team hasn’t paid for anything yet, so there’s nothing to manage.', code: 'no_customer' }, 400)
    }
    const r = await stripe(key, 'billing_portal/sessions', { form: { customer: sub.stripe_customer_id, return_url: base } })
    if (!r.ok) return stripeRefused('portal', r)
    return json({ url: r.data.url })
  }

  // What adding to the plan needs: Pro now, nothing overdue, not paused (M1).
  const { data: plan } = await caller.rpc('team_entitlements', { p_team_id: teamId })
  const standing = {
    comped: Boolean(sub?.comped),
    subscriptionId: sub?.stripe_subscription_id ?? null,
    isPro: plan?.is_pro === true,
    pastDue: sub?.status === 'past_due',
    paused: Boolean(sub?.paused_until),
  }

  // ── Seats ─────────────────────────────────────────────────────────────────
  if (body.action === 'seats') {
    const subscriptionId = standing.subscriptionId
    let item: { id: string; quantity: number } | null = null
    if (subscriptionId) {
      const read = await stripe(key, `subscriptions/${encodeURIComponent(subscriptionId)}`)
      if (!read.ok) return stripeRefused('reading the subscription', read)
      item = proItem(read.data)
    }
    // People holding seats, and open invitations to one (E6e: observers and
    // observer invitations take none).
    const [{ data: members }, { data: invites }] = await Promise.all([
      caller.from('team_members').select('user_id, has_seat').eq('team_id', teamId),
      caller.from('team_invites').select('accepted_at, cancelled_at, expires_at, seat').eq('team_id', teamId),
    ])
    const change = decideSeats({
      team: standing,
      seats: body.seats,
      current: item?.quantity ?? null,
      inUse: (members ?? []).filter((m: { has_seat?: boolean }) => m.has_seat !== false).length + openInvites(invites),
    })
    if ('error' in change) return json(change, 400)
    const r = await stripe(key, `subscription_items/${encodeURIComponent(item!.id)}`, {
      form: seatsForm(change),
      // A double tap within the minute changes it once.
      idempotency: `seats-${subscriptionId}-${change.quantity}-${Math.floor(Date.now() / 60000)}`,
    })
    if (!r.ok) return stripeRefused('changing seats', r)
    return json({ seats: change.quantity })
  }

  // ── Checkout, or packs added to the subscription the team has ─────────────
  const base = appBaseUrl(req, body.appUrl)
  if (!base) return json({ error: 'Set INVITE_APP_URL on this function so it knows where to send people back to.' }, 400)

  const [{ data: team }, { data: held }, { data: who }] = await Promise.all([
    caller.from('teams').select('account_type').eq('id', teamId).maybeSingle(),
    caller.from('team_packs').select('pack_id').eq('team_id', teamId),
    caller.auth.getUser(),
  ])
  if (!team) return json({ error: 'Which team?', code: 'bad_team' }, 400)

  const wanted = Array.isArray(body.packs) ? body.packs : []
  const listed = await priceList()
  if (!listed.ok) return stripeRefused('prices', listed)

  const decided = decide({
    team: { accountType: team.account_type, ...standing },
    held: (held ?? []).map((h: { pack_id: string }) => h.pack_id),
    request: { seats: body.seats ?? null, packs: wanted },
    prices: readPrices(listed.data).ids,
  })
  if ('error' in decided) return json(decided, 400)

  if (decided.kind === 'add') {
    for (const price of decided.prices) {
      // Charged now, and only if the card pays: a declined card adds nothing.
      // The same pack twice in the same minute, from a double tap, is added once.
      // Only for a minute: a pack dropped and added again later is a new purchase.
      const r = await stripe(key, 'subscription_items', {
        form: addPackForm({ subscriptionId: sub!.stripe_subscription_id, price }),
        idempotency: `add-${sub!.stripe_subscription_id}-${price}-${Math.floor(Date.now() / 60000)}`,
      })
      if (!r.ok) return stripeRefused('adding a pack', r)
    }
    return json({ added: wanted })
  }

  const r = await stripe(key, 'checkout/sessions', {
    form: checkoutForm({ teamId, lines: decided.lines, customerId: sub?.stripe_customer_id ?? null, email: who?.user?.email ?? null, base }),
  })
  if (!r.ok) return stripeRefused('checkout', r)
  return json({ url: r.data.url })
})
