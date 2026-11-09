/**
 * stripe-webhook — Stripe's events, applied to a team's plan (build plan E1b).
 * docs/editions/stripe.md explains the whole flow.
 *
 * For each event Stripe sends:
 *   1. Check Stripe's signature over the body exactly as received, with
 *      STRIPE_WEBHOOK_SECRET. Anything unsigned, or signed by anyone else, is
 *      turned away (400) before anything is read or written.
 *   2. Leave events it doesn't listen to, and ones about no subscription (a
 *      one-off payment): answered 200 so Stripe doesn't send them again.
 *   3. Read the subscription as it is now from Stripe, with STRIPE_SECRET_KEY.
 *   4. Call apply_billing() (migration 0015) with the service-role key. It's the
 *      only thing that key may do there: on the live project it holds no table
 *      privileges at all. apply_billing() applies each event once, ignores one
 *      older than the last applied, and keeps the rest.
 *   5. Answer 200 with what happened, whatever apply_billing() decided; 500 only
 *      when something failed (Stripe unreachable, the database refusing), so
 *      Stripe sends the event again later.
 *
 * Deploy with `supabase functions deploy stripe-webhook --no-verify-jwt`: Stripe
 * sends no Supabase login, and the signature is the check. Secrets:
 * STRIPE_SECRET_KEY and STRIPE_WEBHOOK_SECRET (Dashboard → Edge Functions →
 * Secrets). SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY come with the platform.
 * None of them ever leaves here. STRIPE_API_VERSION, if set, pins the shape
 * Stripe answers in; billing-args.js reads both the old and the new shapes.
 *
 * It takes no request for a team, a price or a plan: everything it writes comes
 * from Stripe's signed event and from Stripe itself.
 */
import { createClient } from 'jsr:@supabase/supabase-js@2'
import { verifyStripeSignature } from './signature.js'
import { HANDLED, billingArgs, subscriptionIdOf } from './billing-args.js'

const answer = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

Deno.serve(async req => {
  if (req.method !== 'POST') return answer({ error: 'Expected POST' }, 405)

  const webhookSecret = Deno.env.get('STRIPE_WEBHOOK_SECRET')
  const stripeKey = Deno.env.get('STRIPE_SECRET_KEY')
  if (!webhookSecret || !stripeKey) {
    console.error('[stripe-webhook] STRIPE_WEBHOOK_SECRET or STRIPE_SECRET_KEY is not set')
    return answer({ error: 'Not set up' }, 500)
  }

  // The body exactly as Stripe sent it: the signature is over these bytes.
  const raw = await req.text()
  const checked = await verifyStripeSignature(raw, req.headers.get('Stripe-Signature'), webhookSecret)
  if (!checked.ok) return answer({ error: 'Signature check failed', reason: checked.reason }, 400)

  // deno-lint-ignore no-explicit-any
  let event: any
  try {
    event = JSON.parse(raw)
  } catch {
    return answer({ error: 'Expected a JSON event' }, 400)
  }

  if (!HANDLED.has(event?.type)) return answer({ ignored: 'not listened to', type: event?.type ?? null })
  const subscriptionId = subscriptionIdOf(event)
  if (!subscriptionId) return answer({ ignored: 'no subscription', type: event.type })

  // The subscription as it is now. A deleted one still reads, as canceled.
  const version = Deno.env.get('STRIPE_API_VERSION')
  let res: Response
  try {
    res = await fetch(`https://api.stripe.com/v1/subscriptions/${encodeURIComponent(subscriptionId)}`, {
      headers: { Authorization: `Bearer ${stripeKey}`, ...(version ? { 'Stripe-Version': version } : {}) },
    })
  } catch (e) {
    console.error('[stripe-webhook] Stripe could not be reached', event.id, String(e))
    return answer({ error: 'Stripe could not be reached' }, 500)
  }
  if (!res.ok) {
    console.error('[stripe-webhook] Stripe refused reading the subscription', event.id, res.status)
    return answer({ error: 'The subscription could not be read', status: res.status }, 500)
  }
  const subscription = await res.json()

  const admin = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, {
    auth: { persistSession: false, autoRefreshToken: false },
  })
  const args = billingArgs(event, subscription)
  const { data, error } = await admin.rpc('apply_billing', args)
  if (error) {
    console.error('[stripe-webhook] apply_billing failed', event.id, error.code, error.message)
    return answer({ error: 'It could not be applied' }, 500)
  }

  // Applied, or kept: either way Stripe needn't send it again. The ones that
  // need a person are logged loudly, for M.D. to look at (stripe.md).
  const outcome = data?.outcome ?? null
  if (outcome === 'other_subscription' || outcome === 'unknown_team' || (data?.unknown_packs ?? []).length) {
    console.warn('[stripe-webhook] needs a look', event.id, event.type, outcome, JSON.stringify(data?.unknown_packs ?? []))
  }
  return answer({ received: true, outcome, is_pro: data?.is_pro ?? null })
})
