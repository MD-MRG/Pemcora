/**
 * Step E5c: team notices on the Teams page.
 *
 * In a browser in test mode, with the Teams page mounted for a signed-in owner
 * (tests/fixtures/mount-plan-pages.jsx) and the database answered here, so
 * nothing reaches the live project. The SQL suite proves who may read and
 * dismiss a notice (0006, 0017); notify-admins.mjs proves the emails.
 *
 *   node tests/notices.mjs [screenshot dir]     (dev server on 5173)
 *
 * What it holds the app to:
 *   - each kind of notice in one line, saying what happened and where to go
 *   - the Teams page lists the notices not dismissed, newest first, with when,
 *     which team (when there are several) and a link to deal with it
 *   - Dismiss takes it off and records it; refused, it comes back and says why
 *   - no notices, or none to be had: no section, and the page still works
 */
import { chromium } from 'playwright-core'
import { testContext } from './harness.mjs'

const DIR = process.argv[2] ?? '.'
const BASE = process.env.PEMCORA_BASE ?? 'http://localhost:5173/'
const localhost = new URL(BASE).hostname
const FIXTURE = '/tests/fixtures/mount-plan-pages.jsx'

const log = (k, v, extra = '') => console.log(`${v ? 'PASS' : 'FAIL'}  ${k}${extra ? ' — ' + extra : ''}`)
const sleep = ms => new Promise(r => setTimeout(r, ms))
async function until(check, timeout = 8000) {
  const end = Date.now() + timeout
  while (Date.now() < end) {
    if (await check()) return true
    await sleep(50)
  }
  return false
}

async function launch() {
  for (const channel of ['chrome', 'msedge']) {
    try {
      return await chromium.launch({ channel, headless: true })
    } catch {}
  }
  return await chromium.launch({ headless: true })
}

const NOTICES = [
  { id: 'n-ending', team_id: 'team', kind: 'pro_ending', payload: { ends_at: '2026-12-01T03:00:00Z', stage: 'week' }, created_at: '2026-11-24T03:07:00Z' },
  { id: 'n-optout', team_id: 'team', kind: 'reminder_opt_out', payload: { label: 'smoke alarm check', address: '10 Smith St', suburb: 'Richmond', contact_name: 'Pat Lee' }, created_at: '2026-11-20T01:00:00Z' },
  { id: 'n-invite', team_id: 'other', kind: 'invite_cancelled_no_seats', payload: { email: 'jane@example.com', name: 'Jane Smith' }, created_at: '2026-11-18T01:00:00Z' },
  { id: 'n-other', team_id: 'other', kind: 'payment_failed', payload: { until: '2026-11-21T01:00:00Z', stage: 'day0' }, created_at: '2026-11-14T01:00:00Z' },
]
const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*', 'Access-Control-Allow-Methods': '*' }
const server = { notices: NOTICES, listStatus: 200, dismissStatus: 204, gets: [], patches: [] }

async function backend(route) {
  const req = route.request()
  const url = new URL(req.url())
  if (url.hostname === localhost) return route.continue()
  if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors })
  const reply = (status, body) =>
    route.fulfill({ status, contentType: 'application/json', headers: cors, body: body === undefined ? '' : JSON.stringify(body) })
  if (url.pathname === '/rest/v1/team_notices') {
    if (req.method() === 'GET') {
      server.gets.push(url.search)
      return server.listStatus === 200 ? reply(200, server.notices) : reply(server.listStatus, { message: 'nope', code: '42501' })
    }
    if (req.method() === 'PATCH') {
      server.patches.push({ search: url.search, body: JSON.parse(req.postData() ?? '{}') })
      return server.dismissStatus === 204 ? reply(204) : reply(server.dismissStatus, { message: 'permission denied for table team_notices', code: '42501' })
    }
  }
  if (url.pathname.endsWith('/team_members_list') || url.pathname.endsWith('/all_members_overview')) return reply(200, [])
  if (url.pathname.endsWith('/list_invites') || url.pathname.endsWith('/team_invites')) return reply(200, [])
  if (url.pathname === '/functions/v1/billing') return reply(404, { code: 'NOT_FOUND', message: 'Requested function was not found' })
  return route.abort()
}

const OTHER = { id: 'other', name: 'Southside', description: '', inviteCode: 'y', role: 'owner', memberCount: 1, adminCount: 1 }

const browser = await launch()
const pageErrors = []
try {
  const ctx = await testContext(browser, { viewport: { width: 1280, height: 900 } })
  await ctx.route('**/*', backend)
  const page = await ctx.newPage()
  page.on('pageerror', e => pageErrors.push(e.message))
  await page.goto(BASE, { waitUntil: 'networkidle' })
  const configured = await page.evaluate(async () => (await import('/src/lib/supabase.js')).isSupabaseConfigured)

  // ── The words ─────────────────────────────────────────────────────────────
  const said = await page.evaluate(async list => {
    const { noticeText, noticeDate } = await import('/src/lib/notices.js')
    const out = Object.fromEntries(list.map(n => [n.kind + (n.tag ?? ''), noticeText(n)]))
    out.date = noticeDate('2026-11-23T14:00:00Z')
    return out
  }, [
    { kind: 'pro_ending', payload: { ends_at: '2026-12-01T03:00:00Z' } },
    { kind: 'payment_failed', payload: { until: '2026-11-14T01:00:00Z', stage: 'day3' } },
    { kind: 'packs_removed', payload: { packs: ['av'], reason: 'addon_cancelled' } },
    { kind: 'packs_removed', tag: '-two', payload: { packs: ['av', 'vic_rental'], reason: 'subscription_ended' } },
    { kind: 'invite_cancelled_no_seats', payload: { email: 'jane@example.com', name: 'Jane Smith' } },
    { kind: 'invite_cancelled_no_seats', tag: '-noname', payload: { email: 'jane@example.com' } },
    { kind: 'reminder_opt_out', payload: { label: 'smoke alarm check', address: '10 Smith St', suburb: 'Richmond', contact_name: 'Pat Lee' } },
    { kind: 'something_new', payload: {} },
  ])
  log('Pro ending: when, in Sydney, and what to do', said.pro_ending.title === 'Pro ends on 1 December. Finish the open visits before then; after it the team is on the Free plan.'
    && said.pro_ending.link?.to === '/settings', said.pro_ending.title)
  log('a declined card: the deadline', said.payment_failed.title === "A payment for Pro didn't go through. The card needs updating by 14 November, or the team moves to the Free plan.", said.payment_failed.title)
  log('add-ons removed: which, and why', said.packs_removed.title === 'AV maintenance and commissioning was removed because its add-on was cancelled. Visits already done are kept.'
    && said['packs_removed-two'].title.startsWith('AV maintenance and commissioning, Victorian rental safety checks were removed because Pro ended.'), said['packs_removed-two'].title)
  log('an invitation cancelled: the plan\'s own words, naming the person',
    said.invite_cancelled_no_seats.title === 'The invitation for Jane Smith (jane@example.com) was cancelled because all seats are taken.'
    && said['invite_cancelled_no_seats-noname'].title === 'The invitation for jane@example.com was cancelled because all seats are taken.')
  log('a client turning off reminders: who, which check, where, and Checks due',
    said.reminder_opt_out.title === 'Pat Lee turned off re-check reminders for the smoke alarm check at 10 Smith St, Richmond.' && said.reminder_opt_out.link?.to === '/checks-due')
  log('a kind it doesn\'t know still says something', said.something_new.title === 'A new notice for this team.')
  log('when it came, as a short date in Sydney', said.date === '24 Nov', said.date)

  if (!configured) {
    console.log('(the page checks need VITE_SUPABASE_URL in .env, and were skipped; nothing is sent there)')
  } else {
    const section = () => page.getByRole('region', { name: 'Notices' })
    const items = () => section().getByRole('listitem')

    // ── The Teams page ──────────────────────────────────────────────────────
    await page.evaluate(async ({ F, other }) => (await import(F)).mountTeams('owner', [other]), { F: FIXTURE, other: OTHER })
    log('the Teams page lists the notices', await until(async () => (await items().count()) === 4))
    const texts = await items().allTextContents()
    log('…newest first, in their words', texts[0].startsWith('Pro ends on 1 December') && texts[1].startsWith('Pat Lee turned off') && texts[2].startsWith('The invitation for Jane Smith'), JSON.stringify(texts))
    log('…each with its team, when there are several, and when it came',
      texts[0].includes('Northpoint · 24 Nov') && texts[2].includes('Southside · 18 Nov'), texts[0])
    log('…asking only for the ones not dismissed, newest first',
      server.gets.length >= 1 && /read_at=is\.null/.test(server.gets[0]) && /order=created_at\.desc/.test(server.gets[0]) && /limit=50/.test(server.gets[0]), server.gets[0])
    log('…linking to Settings for the team being worked in, not for another team',
      (await items().nth(0).getByRole('link', { name: 'Plan and billing' }).count()) === 1
      && (await items().nth(3).getByRole('link').count()) === 0 && texts[3].includes('Southside · 14 Nov'), texts[3])
    await page.screenshot({ path: `${DIR}/team-notices.png` })

    server.patches.length = 0
    await section().getByRole('button', { name: /^Dismiss: Pat Lee turned off/ }).click()
    log('Dismiss takes it off', await until(async () => (await items().count()) === 3) && !(await section().textContent()).includes('Pat Lee'))
    log('…recording when, for that notice only',
      server.patches.length === 1 && server.patches[0].search === '?id=eq.n-optout' && Object.keys(server.patches[0].body).join() === 'read_at'
      && !Number.isNaN(Date.parse(server.patches[0].body.read_at)), JSON.stringify(server.patches))

    server.dismissStatus = 403
    await section().getByRole('button', { name: /^Dismiss: The invitation/ }).click()
    log('refused, it comes back, in its place, and says why',
      await until(async () => (await items().count()) === 3 && /permission denied/.test(await page.textContent('body')))
      && (await items().allTextContents())[1].startsWith('The invitation for Jane Smith'))
    server.dismissStatus = 204

    await section().getByRole('link', { name: 'Plan and billing' }).click()
    log('a notice\'s link goes where it\'s dealt with', await until(async () => (await page.evaluate(() => location.hash)) === '#/settings'))

    // One team: no team names.
    await page.goto(BASE, { waitUntil: 'networkidle' })
    server.notices = NOTICES.slice(0, 1)
    await page.evaluate(async F => (await import(F)).mountTeams('owner'), FIXTURE)
    await until(async () => (await items().count()) === 1)
    log('with one team, no team name', !(await items().first().textContent()).includes('Northpoint ·'))

    server.notices = [{ id: 'n-x', team_id: 'team', kind: 'reminder_opt_out', payload: { contact_name: '<img src=x onerror=alert(1)>', label: 'check' }, created_at: '2026-11-20T01:00:00Z' }]
    await page.goto(BASE, { waitUntil: 'networkidle' })
    await page.evaluate(async F => (await import(F)).mountTeams('owner'), FIXTURE)
    await until(async () => (await items().count()) === 1)
    log('anything typed shows as text', (await section().locator('img').count()) === 0 && (await items().first().textContent()).startsWith('<img src=x'))

    server.notices = []
    await page.goto(BASE, { waitUntil: 'networkidle' })
    await page.evaluate(async F => (await import(F)).mountTeams('owner'), FIXTURE)
    await until(async () => (await page.getByRole('heading', { name: 'Your teams' }).count()) === 1)
    await sleep(400)
    log('no notices: no section', (await section().count()) === 0)

    server.notices = NOTICES
    server.listStatus = 500
    await page.goto(BASE, { waitUntil: 'networkidle' })
    await page.evaluate(async F => (await import(F)).mountTeams('owner'), FIXTURE)
    await until(async () => (await page.getByRole('heading', { name: 'Your teams' }).count()) === 1)
    await sleep(400)
    log('none to be had: no section, and the page still works',
      (await section().count()) === 0 && (await page.getByRole('heading', { name: 'Create a team' }).count()) === 1)
    server.listStatus = 200
  }

  log('no page errors', pageErrors.length === 0, pageErrors.join(' | '))
  await ctx.close()
} catch (e) {
  log('suite threw before finishing', false, e.message.split('\n')[0])
} finally {
  await browser.close()
}
