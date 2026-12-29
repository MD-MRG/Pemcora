/**
 * notify-admins — emails each team notice to the team's owners and admins
 * (build plan E5b).
 *
 * Supabase Cron calls it every 5 minutes (migration 0017, job
 * pemcora-notify-admins), with the shared secret from Supabase Vault in the
 * x-notify-secret header. Anything without that secret is turned away before
 * the database is touched. As with stripe-webhook, there's no Supabase login on
 * the call, so it's deployed with the platform's login check off:
 *
 *   npx supabase@latest functions deploy notify-admins --no-verify-jwt --project-ref ygqcmlzanegqjmpbkbwc
 *
 * Secrets: NOTIFY_ADMINS_SECRET (the same as Vault's notify_admins_secret),
 * and, as for send-invite and deliver-report, RESEND_API_KEY, INVITE_FROM and
 * INVITE_APP_URL. Without RESEND_API_KEY it takes nothing: the notices wait,
 * due, until it's set, rather than failing their five tries.
 *
 * Each run: claim_notice_emails() hands over up to 25 notices due, each with
 * its team, the owners' and admins' confirmed addresses and, for Pro ending,
 * the open visits. One email per notice goes to all of them, through Resend,
 * with the notice's id as Resend's idempotency key, so a notice taken again
 * after a run that died mid-way isn't emailed twice. finish_notice_email()
 * records how each went: sent, no_recipients, or failed with Resend's reason
 * (0017 tries it again later, and gives up after five).
 *
 * The service-role key reaches the database only through those two functions:
 * on the live project it holds no table privileges.
 */
import { createClient } from 'jsr:@supabase/supabase-js@2'
import { fromLine } from '../deliver-report/message.js'
import { appBase, noticeEmail, secretMatches } from './message.js'

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

type Notice = {
  notice_id: string
  kind: string
  payload: Record<string, unknown> | null
  team_name: string | null
  recipients: string[] | null
  open_visits: unknown[] | null
}

Deno.serve(async req => {
  if (req.method !== 'POST') return json({ error: 'POST only.' }, 405)

  const secret = Deno.env.get('NOTIFY_ADMINS_SECRET') ?? ''
  if (secret.length < 32) {
    return json({ error: 'Set NOTIFY_ADMINS_SECRET on this function (Vault: notify_admins_secret).' }, 500)
  }
  if (!secretMatches(req.headers.get('x-notify-secret'), secret)) return json({ error: 'Not allowed.' }, 401)

  const key = Deno.env.get('RESEND_API_KEY')
  if (!key) return json({ sent: 0, failed: 0, skipped: 0, waiting: 'no-mailer' })
  const app = appBase(Deno.env.get('INVITE_APP_URL'))
  if (!app) return json({ error: 'Set INVITE_APP_URL on this function so the emails can link to the app.' }, 500)

  const db = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, {
    auth: { persistSession: false, autoRefreshToken: false },
  })

  const { data, error } = await db.rpc('claim_notice_emails', { p_limit: 25 })
  if (error) {
    console.error('claim_notice_emails failed', error.message)
    return json({ error: 'The notices could not be read.' }, 500)
  }

  const from = fromLine(Deno.env.get('INVITE_FROM'), '')
  const tally = { sent: 0, failed: 0, skipped: 0 }
  for (const n of (data ?? []) as Notice[]) {
    const to = (n.recipients ?? []).filter(Boolean).slice(0, 50)
    let outcome = 'no_recipients'
    let why: string | null = null

    if (to.length) {
      const message = noticeEmail({
        kind: n.kind,
        payload: n.payload,
        teamName: n.team_name,
        openVisits: n.open_visits ?? [],
        appUrl: app,
      })
      try {
        const res = await fetch('https://api.resend.com/emails', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${key}`,
            'Content-Type': 'application/json',
            'Idempotency-Key': `notice-${n.notice_id}`,
          },
          body: JSON.stringify({ from, to, subject: message.subject, text: message.text, html: message.html }),
        })
        if (res.ok) outcome = 'sent'
        else {
          outcome = 'failed'
          why = `Resend said ${res.status}: ${(await res.text()).slice(0, 300)}`
        }
      } catch (e) {
        outcome = 'failed'
        why = `Resend couldn't be reached: ${(e as Error)?.message ?? e}`
      }
    }

    const { error: finishError } = await db.rpc('finish_notice_email', {
      p_notice_id: n.notice_id,
      p_outcome: outcome,
      p_error: why,
    })
    // Its 10-minute hold runs out, and the next run takes it again; the
    // idempotency key keeps a sent one from going twice.
    if (finishError) console.error('finish_notice_email failed', n.notice_id, finishError.message)
    if (why) console.warn('notice email failed', n.notice_id, why)
    tally[outcome === 'sent' ? 'sent' : outcome === 'failed' ? 'failed' : 'skipped']++
  }

  return json(tally)
})
