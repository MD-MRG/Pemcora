/**
 * Step E5b: the notify-admins Edge Function.
 *
 * Not a browser suite. It loads the function itself, index.ts, in Node: Node
 * strips its types, a hook stands in for the Supabase client, and `Deno`,
 * Resend and the database are stand-ins too. The SQL suite proves the two
 * database functions it calls (E5a, migration 0017).
 *
 *   node tests/notify-admins.mjs
 *
 * What it holds the function to:
 *   - each kind of notice says what happened, to whom, and what to do, with a
 *     link into the app; Pro ending lists the open visits; anything typed is
 *     one line and escaped in HTML; the pack names match the registry
 *   - nothing is read without the cron job's secret, and nothing is taken
 *     while there's no email key (the notices wait)
 *   - it takes the notices with the service-role key, emails each one to its
 *     owners and admins through Resend with the notice's id as the idempotency
 *     key, and says how each went: sent, no_recipients, or failed with the reason
 */
import { registerHooks } from 'node:module'
import { readFileSync } from 'node:fs'

const log = (k, v, extra = '') => console.log(`${v ? 'PASS' : 'FAIL'}  ${k}${extra ? ' — ' + extra : ''}`)

// ── message.js ──────────────────────────────────────────────────────────────
const M = await import('../supabase/functions/notify-admins/message.js')
const { PACKS } = await import('../src/data/packs/index.js')
const APP = 'https://md-mrg.github.io/pemcora/'

const addons = PACKS.filter(p => p.id !== 'core')
log('the pack names are the registry\'s, every add-on pack and no other',
  addons.every(p => M.PACK_LABELS[p.id] === p.label) && Object.keys(M.PACK_LABELS).length === addons.length,
  JSON.stringify(M.PACK_LABELS))
log('the app\'s address: https, ending in a slash',
  M.appBase('https://md-mrg.github.io/pemcora') === APP && M.appBase(APP) === APP && M.appBase('http://localhost:5173') === 'http://localhost:5173/')
log('…and nothing else', M.appBase('http://example.com/') === null && M.appBase('javascript:alert(1)') === null && M.appBase('') === null && M.appBase(undefined) === null)

const SECRET = 'a'.repeat(32) + 'b'.repeat(32)
log('the cron job\'s secret matches', M.secretMatches(SECRET, SECRET))
log('…a different one, a part of it, a longer one or none doesn\'t',
  !M.secretMatches('c'.repeat(64), SECRET) && !M.secretMatches(SECRET.slice(0, 63), SECRET) && !M.secretMatches(SECRET + 'x', SECRET)
  && !M.secretMatches('', SECRET) && !M.secretMatches(null, SECRET))
log('…and a function secret under 32 characters lets nothing in', !M.secretMatches('short', 'short'))

const VISITS = [
  { client: 'Harbour Flats', address: '10 Smith St', suburb: 'Richmond', workflow: 'Smoke alarm safety check', started_at: '2026-11-02T22:00:00Z' },
  { client: 'Bay Units', address: '2 Bay Rd', suburb: '', workflow: 'Electrical safety check', started_at: '2026-11-05T01:00:00Z' },
]
let m = M.noticeEmail({ kind: 'pro_ending', payload: { ends_at: '2026-12-01T03:00:00Z', stage: 'week' }, teamName: 'Northpoint', openVisits: VISITS, appUrl: APP })
log('Pro ending: when, in Sydney\'s date', m.subject === 'Pemcora Pro for Northpoint ends on 1 December 2026' && /Pro for Northpoint ends on 1 December 2026\. After that the team is on the Free plan/.test(m.text), m.subject)
log('…and the open visits to finish, each with its client, site, check and start',
  m.text.includes('Finish these open visits before then:')
  && m.text.includes('- Harbour Flats · 10 Smith St, Richmond (Smoke alarm safety check, started 3 November 2026)')
  && m.text.includes('- Bay Units · 2 Bay Rd (Electrical safety check, started 5 November 2026)')
  && (m.html.match(/<li>/g) ?? []).length === 2)
log('…with a link to Settings, where billing is', m.text.includes(`Open Settings: ${APP}#/settings`) && m.html.includes(`href="${APP}#/settings"`))
m = M.noticeEmail({ kind: 'pro_ending', payload: { ends_at: '2026-12-01T03:00:00Z', stage: 'day' }, teamName: 'Northpoint', openVisits: [], appUrl: APP })
log('…the last day says tomorrow, and no open visits says so',
  m.html.includes('Pro ends tomorrow, 1 December 2026') && m.text.includes('There are no open visits to finish.') && !m.text.includes('Finish these'))

m = M.noticeEmail({ kind: 'payment_failed', payload: { since: '2026-11-07T01:00:00Z', until: '2026-11-14T01:00:00Z', stage: 'day0' }, teamName: 'Northpoint', appUrl: APP })
log('a declined card: the deadline, and what happens after it',
  /Update the card by 14 November 2026, or the team moves to the Free plan\./.test(m.text) && m.subject === "the payment for Pemcora Pro didn't go through", m.subject)
log('…and where to update it', m.text.includes('Update the card on the banner') && m.text.includes(`Update the card: ${APP}`))
m = M.noticeEmail({ kind: 'payment_failed', payload: { until: '2026-11-14T01:00:00Z', stage: 'day6' }, teamName: 'Northpoint', appUrl: APP })
log('…day 6 is the last reminder', m.subject.startsWith('Last reminder: ') && m.html.includes('Last reminder: update the card'))

m = M.noticeEmail({ kind: 'packs_removed', payload: { packs: ['qld_electrical'], reason: 'addon_cancelled' }, teamName: 'Northpoint', appUrl: APP })
log('an add-on removed: which, and why',
  m.subject === 'Queensland electrical and smoke alarm compliance was removed from Northpoint'
  && m.text.includes('removed from Northpoint because its add-on was cancelled.') && m.text.includes('Visits already done under it are kept.'))
m = M.noticeEmail({ kind: 'packs_removed', payload: { packs: ['av', 'vic_rental'], reason: 'subscription_ended' }, teamName: 'Northpoint', appUrl: APP })
log('…several, because Pro ended, listed',
  m.text.includes('These add-on packs were removed from Northpoint because Pro has ended.')
  && m.text.includes('- AV maintenance and commissioning') && m.text.includes('- Victorian rental safety checks') && m.text.includes('under them are kept'))
m = M.noticeEmail({ kind: 'packs_removed', payload: { packs: ['nsw_new'] }, teamName: 'Northpoint', appUrl: APP })
log('…a pack it doesn\'t know by name goes by its id', m.subject === 'nsw_new was removed from Northpoint')

m = M.noticeEmail({ kind: 'invite_cancelled_no_seats', payload: { email: 'jane@example.com', name: 'Jane Smith', seats: 3 }, teamName: 'Northpoint', appUrl: APP })
log('an invitation cancelled for want of seats: the plan\'s own words, naming the person',
  m.text.startsWith('The invitation for Jane Smith (jane@example.com) was cancelled because all seats are taken.') && m.text.includes(`Open Teams: ${APP}#/teams`))
m = M.noticeEmail({ kind: 'invite_cancelled_no_seats', payload: { email: 'jane@example.com' }, teamName: 'Northpoint', appUrl: APP })
log('…by the address alone when it has no name', m.text.startsWith('The invitation for jane@example.com was cancelled'))

// E6f: seats and observers.
m = M.noticeEmail({ kind: 'joined_as_observer', payload: { email: 'jane@example.com', name: 'Jane Smith', seats: 2 }, teamName: 'Northpoint', appUrl: APP })
log('E6f: someone joining as an observer: who, why, what an observer is, and the Teams page',
  m.subject === 'Jane Smith (jane@example.com) joined Northpoint as an observer'
  && m.text.startsWith('Jane Smith (jane@example.com) joined Northpoint as an observer because all seats are taken.')
  && /sees the team’s work but can’t change anything/.test(m.text) && m.text.includes(`Open Teams: ${APP}#/teams`), m.subject)
m = M.noticeEmail({ kind: 'joined_as_observer', payload: { email: 'jo@example.com' }, teamName: 'Northpoint', appUrl: APP })
log('E6f: …by the address alone when there\'s no name', m.text.startsWith('jo@example.com joined Northpoint as an observer'))
m = M.noticeEmail({ kind: 'seats_reduced', payload: { seats: 1, observers: ['kim@example.com', 'lee@example.com'] }, teamName: 'Northpoint', appUrl: APP })
log('E6f: seats reduced: how many now, nobody removed, and who are observers, listed',
  m.text.startsWith('Northpoint has 1 seat now, fewer than the people holding them')
  && m.text.includes('Nobody was removed.') && m.text.includes('Now observers:') && m.text.includes('- kim@example.com') && m.text.includes('- lee@example.com')
  && m.text.includes(`Open Teams: ${APP}#/teams`), m.text.slice(0, 200))
m = M.noticeEmail({ kind: 'seats_reduced', payload: {}, teamName: 'Northpoint', appUrl: APP })
log('E6f: …with nothing said, still a sentence', m.text.startsWith('Northpoint has fewer seats now') && !m.text.includes('Now observers:'))
m = M.noticeEmail({ kind: 'joined_as_observer', payload: { email: '<b>x</b>@y.z', name: 'A\nB' }, teamName: 'Northpoint', appUrl: APP })
log('E6f: …a name and address typed by someone are one line and escaped', !m.html.includes('<b>x') && !m.subject.includes('\n'))

m = M.noticeEmail({ kind: 'reminder_opt_out', payload: { label: 'smoke alarm check', address: '10 Smith St', suburb: 'Richmond', contact_name: 'Pat Lee', contact_email: 'pat@example.com' }, teamName: 'Northpoint', appUrl: APP })
log('a client turning off reminders: who, which check, where',
  m.text.startsWith('Pat Lee said re-check reminders for the smoke alarm check at 10 Smith St, Richmond are no longer needed')
  && m.subject === 'Re-check reminders turned off for 10 Smith St, Richmond' && m.text.includes(`#/checks-due`))

m = M.noticeEmail({ kind: 'something_new', payload: {}, teamName: 'Northpoint', appUrl: APP })
log('a kind it doesn\'t know yet still says there\'s a notice', m.subject === 'A new notice for Northpoint on Pemcora' && m.text.includes(`Open Pemcora: ${APP}`))
log('…and every email says why it came', m.text.endsWith("You're getting this because you're an owner or admin of Northpoint on Pemcora."))

m = M.noticeEmail({
  kind: 'pro_ending', payload: { ends_at: '2026-12-01T03:00:00Z' }, teamName: '<script>alert(1)</script>',
  openVisits: [{ client: 'Evil\nBcc: x@y.z', address: '<img src=x onerror=alert(1)>', workflow: 'x' }], appUrl: APP,
})
log('anything typed is escaped in the HTML', !m.html.includes('<script>') && !m.html.includes('<img') && m.html.includes('&lt;script&gt;'))
log('…and is one line in the text and the subject', !m.subject.includes('\n') && m.text.includes('- Evil Bcc: x@y.z · '))

// ── index.ts, the handler ───────────────────────────────────────────────────
const SOURCE = readFileSync(new URL('../supabase/functions/notify-admins/index.ts', import.meta.url), 'utf8')
log('the deploy note says the platform\'s login check is off', SOURCE.includes('--no-verify-jwt'))

const STUB = 'data:text/javascript,' + encodeURIComponent('export const createClient = (...a) => globalThis.__supabase(...a)')
registerHooks({
  resolve: (spec, ctx, next) => (spec.startsWith('jsr:@supabase/supabase-js') ? { url: STUB, shortCircuit: true } : next(spec, ctx)),
})

const env = {
  SUPABASE_URL: 'https://x.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'service-key', SUPABASE_ANON_KEY: 'anon-key',
  NOTIFY_ADMINS_SECRET: SECRET, RESEND_API_KEY: 're_test', INVITE_FROM: 'Pemcora <hello@pemcora.test>', INVITE_APP_URL: 'https://md-mrg.github.io/pemcora',
}
let handler
globalThis.Deno = { serve: h => (handler = h), env: { get: k => env[k] } }

const N = (id, extra = {}) => ({
  notice_id: id, kind: 'packs_removed', payload: { packs: ['av'], reason: 'addon_cancelled' }, created_at: '2026-11-10T00:00:00Z',
  tries: 1, team_id: 't1', team_name: 'Northpoint', account_type: 'provider', recipients: ['owner@np.test', 'admin@np.test'], open_visits: [], ...extra,
})
const server = { notices: [], claimError: null, finishError: null, resend: () => new Response('{"id":"em_1"}', { status: 200 }) }
const calls = { made: [], rpc: [], resend: [] }
globalThis.__supabase = (url, key, options) => {
  calls.made.push({ url, key, options })
  return {
    rpc: async (name, args) => {
      calls.rpc.push({ name, args })
      if (name === 'claim_notice_emails') return server.claimError ? { data: null, error: server.claimError } : { data: server.notices, error: null }
      return server.finishError ? { data: null, error: server.finishError } : { data: args.p_outcome, error: null }
    },
  }
}
globalThis.fetch = async (url, init) => {
  calls.resend.push({ url, init, body: JSON.parse(init.body) })
  return server.resend(url, init)
}
const quiet = { warn: [], error: [] }
console.warn = (...a) => quiet.warn.push(a.join(' '))
console.error = (...a) => quiet.error.push(a.join(' '))

await import('../supabase/functions/notify-admins/index.ts')
log('the function starts', typeof handler === 'function')

const reset = () => {
  calls.made.length = 0
  calls.rpc.length = 0
  calls.resend.length = 0
  quiet.warn.length = 0
  quiet.error.length = 0
}
const call = async ({ secret = SECRET, method = 'POST' } = {}) => {
  const res = await handler(new Request('https://x.supabase.co/functions/v1/notify-admins', {
    method, ...(method === 'POST' ? { body: '{}' } : {}), headers: secret === null ? {} : { 'x-notify-secret': secret },
  }))
  return { status: res.status, body: await res.json().catch(() => null) }
}
const finished = () => calls.rpc.filter(c => c.name === 'finish_notice_email').map(c => [c.args.p_notice_id, c.args.p_outcome, c.args.p_error])

for (const [what, opts] of [['no secret', { secret: null }], ['another secret', { secret: 'z'.repeat(64) }], ['part of the secret', { secret: SECRET.slice(0, 40) }]]) {
  reset()
  const r = await call(opts)
  log(`${what}: 401, and nothing read or sent`, r.status === 401 && calls.rpc.length === 0 && calls.resend.length === 0 && calls.made.length === 0, JSON.stringify(r))
}
reset()
let r = await call({ method: 'GET' })
log('anything but POST: 405', r.status === 405 && calls.rpc.length === 0)

reset()
env.NOTIFY_ADMINS_SECRET = ''
r = await call()
log('the function\'s own secret not set: 500, saying so, and nothing read', r.status === 500 && /NOTIFY_ADMINS_SECRET/.test(r.body?.error) && calls.rpc.length === 0)
env.NOTIFY_ADMINS_SECRET = SECRET

reset()
delete env.RESEND_API_KEY
server.notices = [N('n1')]
r = await call()
log('no email key yet: nothing taken, so the notices wait', r.status === 200 && r.body?.waiting === 'no-mailer' && calls.rpc.length === 0)
env.RESEND_API_KEY = 're_test'

reset()
delete env.INVITE_APP_URL
r = await call()
log('no app address: 500, saying so, nothing taken', r.status === 500 && /INVITE_APP_URL/.test(r.body?.error) && calls.rpc.length === 0)
env.INVITE_APP_URL = 'https://md-mrg.github.io/pemcora'

// A run: one to send, one with nobody to send to, one Resend refuses.
reset()
server.notices = [
  N('n-sent', { kind: 'pro_ending', payload: { ends_at: '2026-12-01T03:00:00Z', stage: 'week' }, open_visits: VISITS }),
  N('n-nobody', { recipients: [] }),
  N('n-refused'),
]
server.resend = (url, init) => (JSON.parse(init.body).subject.includes('AV maintenance')
  ? new Response('{"message":"Too many requests"}', { status: 429 })
  : new Response('{"id":"em_1"}', { status: 200 }))
r = await call()
log('a run: says how many went, failed and were skipped', r.status === 200 && JSON.stringify(r.body) === '{"sent":1,"failed":1,"skipped":1}', JSON.stringify(r.body))
log('…taking up to 25 notices with the service-role key, no login kept',
  calls.made[0]?.key === 'service-key' && calls.made[0]?.options?.auth?.persistSession === false
  && calls.rpc[0]?.name === 'claim_notice_emails' && calls.rpc[0]?.args?.p_limit === 25)
const first = calls.resend[0]
log('…one email per notice through Resend, to its owners and admins',
  calls.resend.length === 2 && first.url === 'https://api.resend.com/emails' && JSON.stringify(first.body.to) === '["owner@np.test","admin@np.test"]',
  JSON.stringify(calls.resend.map(c => c.body.to)))
log('…with the email key, and the notice\'s id as the idempotency key',
  first.init.headers.Authorization === 'Bearer re_test' && first.init.headers['Idempotency-Key'] === 'notice-n-sent')
log('…from Pemcora\'s address', first.body.from === '"Pemcora" <hello@pemcora.test>', first.body.from)
const expected = M.noticeEmail({ kind: 'pro_ending', payload: { ends_at: '2026-12-01T03:00:00Z', stage: 'week' }, teamName: 'Northpoint', openVisits: VISITS, appUrl: APP })
log('…saying what message.js says, with the open visits and links into the app',
  first.body.subject === expected.subject && first.body.text === expected.text && first.body.html === expected.html)
log('…and nobody emailed for a notice with nobody to email', !calls.resend.some(c => c.init.headers['Idempotency-Key'] === 'notice-n-nobody'))
const done = finished()
log('each is recorded: sent, no_recipients, failed with Resend\'s reason',
  JSON.stringify(done.map(d => d.slice(0, 2))) === '[["n-sent","sent"],["n-nobody","no_recipients"],["n-refused","failed"]]'
  && done[0][2] === null && /^Resend said 429: .*Too many requests/.test(done[2][2] ?? ''), JSON.stringify(done))

reset()
server.notices = [N('n-down')]
server.resend = () => { throw new TypeError('fetch failed') }
r = await call()
log('Resend unreachable: failed, with why, and the run still answers 200',
  r.status === 200 && r.body?.failed === 1 && finished()[0]?.[1] === 'failed' && /couldn't be reached: fetch failed/.test(finished()[0]?.[2] ?? ''))
server.resend = () => new Response('{"id":"em_1"}', { status: 200 })

reset()
server.notices = [N('n-many', { recipients: Array.from({ length: 60 }, (_, i) => `a${i}@np.test`) })]
await call()
log('at most 50 addresses on one email (Resend\'s limit)', calls.resend[0]?.body.to.length === 50)

reset()
server.claimError = { message: 'permission denied' }
r = await call()
log('the notices can\'t be read: 500, nothing sent', r.status === 500 && calls.resend.length === 0 && finished().length === 0 && quiet.error.length === 1)
server.claimError = null

reset()
server.notices = [N('n-a'), N('n-b')]
server.finishError = { message: 'connection reset' }
r = await call()
log('recording one fails: logged, and the rest still go', r.status === 200 && calls.resend.length === 2 && finished().length === 2
  && quiet.error.filter(e => e.includes('finish_notice_email failed')).length === 2)
server.finishError = null

reset()
server.notices = []
r = await call()
log('nothing due: nothing sent', r.status === 200 && JSON.stringify(r.body) === '{"sent":0,"failed":0,"skipped":0}' && calls.resend.length === 0)
