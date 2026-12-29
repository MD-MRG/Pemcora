/**
 * Step E6f (part b): seats and observers on the Teams page and in Settings, the
 * notices about them, and the Paused banner.
 *
 * In a browser in test mode, with the pages mounted for a signed-in person
 * (tests/fixtures/mount-plan-pages.jsx) and the database and the billing
 * function answered here, so nothing reaches the live project or Stripe. The SQL
 * suite proves the rules (0020); billing.mjs proves the seats action;
 * notify-admins.mjs proves the emails.
 *
 *   node tests/seats-app.mjs        (dev server on 5173)
 *
 * What it holds the app to:
 *   - the Accounts table says who holds a seat; the owner gives and takes seats,
 *     an admin can't; a seat refused for want of one offers a seat more
 *   - an invitation can be for a seat or as an observer, and says which
 *   - Settings: more seats go to the billing function; fewer than the people
 *     holding them asks the owner to pick who becomes an observer first, and an
 *     admin is told the owner does that
 *   - the two new notices in one line each, with where to go
 *   - a pause in Stripe shows when Pro ends
 */
import { chromium } from 'playwright-core'
import { testContext } from './harness.mjs'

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

const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*', 'Access-Control-Allow-Methods': '*' }
const MEMBERS = [
  { user_id: 'user', email: 'sam@example.com', team_id: 'team', team_name: 'Northpoint', role: 'owner', joined_at: '2026-01-01T00:00:00Z', has_seat: true },
  { user_id: 'u-kim', email: 'kim@example.com', team_id: 'team', team_name: 'Northpoint', role: 'member', joined_at: '2026-02-01T00:00:00Z', has_seat: true },
  { user_id: 'u-lee', email: 'lee@example.com', team_id: 'team', team_name: 'Northpoint', role: 'member', joined_at: '2026-03-01T00:00:00Z', has_seat: false },
]
const server = {
  members: MEMBERS,
  invites: [{ id: 'i1', team_id: 'team', email: 'obs@example.com', token: 't1', created_at: '2026-11-10T00:00:00Z', expires_at: '2999-01-01T00:00:00Z', accepted_at: null, seat: false }],
  seatRefuse: false,
  plan: null,
  calls: [],
}

async function backend(route) {
  const req = route.request()
  const url = new URL(req.url())
  if (url.hostname === localhost) return route.continue()
  if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors })
  const reply = (status, body) =>
    route.fulfill({ status, contentType: 'application/json', headers: cors, body: body === undefined ? '' : JSON.stringify(body) })
  const body = () => JSON.parse(req.postData() ?? '{}')
  if (url.hostname === 'plan.test') return reply(200, server.plan)
  if (url.pathname.endsWith('/rpc/all_members_overview')) return reply(200, server.members)
  if (url.pathname.endsWith('/rpc/team_members_list')) {
    return reply(200, server.members.filter(m => m.team_id === 'team').map(m => ({ user_id: m.user_id, email: m.email, role: m.role, joined_at: m.joined_at, has_seat: m.has_seat })))
  }
  if (url.pathname.endsWith('/rpc/set_member_seat')) {
    const b = body()
    server.calls.push({ seat: b })
    if (server.seatRefuse) return reply(400, { code: 'PT402', message: 'This team\'s plan has 2 seats, and every one is taken', hint: 'upgrade', details: null })
    server.members = server.members.map(m => (m.user_id === b.p_user_id && m.team_id === b.p_team_id ? { ...m, has_seat: b.p_seat } : m))
    return reply(200, { user_id: b.p_user_id, has_seat: b.p_seat })
  }
  if (url.pathname.endsWith('/rpc/team_entitlements')) return reply(200, { is_pro: true, seat_limit: 2, seats_held: 2, packs: ['core'] })
  if (url.pathname === '/rest/v1/team_invites') return reply(200, server.invites)
  if (url.pathname === '/rest/v1/team_notices') return reply(200, [])
  if (url.pathname === '/functions/v1/send-invite') {
    const b = body()
    server.calls.push({ invite: b })
    return reply(200, { link: 'https://app.test/?invite=x', emailed: true, email: b.email })
  }
  if (url.pathname === '/functions/v1/billing') {
    const b = body()
    server.calls.push({ billing: b })
    if (b.action === 'prices') return reply(200, { currency: 'aud', pro: 2900, packs: {} })
    if (b.action === 'seats') {
      server.plan = { ...server.plan, seatLimit: b.seats }
      return reply(200, { seats: b.seats })
    }
    return reply(200, { url: 'https://billing.stripe.test/y' })
  }
  if (url.pathname === '/rest/v1/teams') return reply(200, { addons_wanted: [] })
  return route.abort()
}

const browser = await launch()
const pageErrors = []
try {
  const ctx = await testContext(browser, { viewport: { width: 1280, height: 900 } })
  await ctx.route('**/*', backend)
  const page = await ctx.newPage()
  page.on('pageerror', e => pageErrors.push(e.message))
  await page.goto(BASE, { waitUntil: 'networkidle' })
  const configured = await page.evaluate(async () => (await import('/src/lib/supabase.js')).isSupabaseConfigured)
  const body = () => page.textContent('body')

  // ── The words ─────────────────────────────────────────────────────────────
  const said = await page.evaluate(async () => {
    const { noticeText } = await import('/src/lib/notices.js')
    return {
      joined: noticeText({ kind: 'joined_as_observer', payload: { email: 'jane@example.com', name: 'Jane Smith', seats: 2 } }),
      joinedCode: noticeText({ kind: 'joined_as_observer', payload: { email: 'jo@example.com', name: '' } }),
      reduced: noticeText({ kind: 'seats_reduced', payload: { seats: 1, observers: ['kim@example.com', 'lee@example.com'] } }),
      reducedOne: noticeText({ kind: 'seats_reduced', payload: { seats: 2, observers: ['kim@example.com'] } }),
    }
  })
  log('someone joining as an observer: who, why, and the Teams page',
    said.joined.title === 'Jane Smith (jane@example.com) joined as an observer because all seats are taken.' && said.joined.link?.to === '/teams', said.joined.title)
  log('…with no name, the address', said.joinedCode.title === 'jo@example.com joined as an observer because all seats are taken.', said.joinedCode.title)
  log('seats reduced: how many now, and who are observers',
    said.reduced.title === 'The team has 1 seat now, so kim@example.com, lee@example.com are observers until given a seat again.' && said.reduced.link?.to === '/teams', said.reduced.title)
  log('…one person said as one', said.reducedOne.title === 'The team has 2 seats now, so kim@example.com is an observer until given a seat again.', said.reducedOne.title)

  // ── The Paused banner ─────────────────────────────────────────────────────
  const banners = await page.evaluate(async () => {
    const ent = await import('/src/lib/entitlements.js')
    const now = new Date('2026-11-02T00:00:00Z')
    const base = { enforced: true, isPro: true, worker: true }
    return {
      paused: ent.planBanners({ ...base, pausedUntil: '2026-11-30T13:30:00Z' }, now),
      over: ent.planBanners({ ...base, pausedUntil: '2026-11-01T00:00:00Z' }, now),
      cancelFirst: ent.planBanners({ ...base, pausedUntil: '2026-11-30T13:30:00Z', cancelAt: '2026-11-20T13:30:00Z' }, now),
    }
  })
  log('paused in Stripe: a banner with the day Pro ends, in Sydney',
    banners.paused.length === 1 && banners.paused[0].kind === 'paused' && banners.paused[0].title === "Billing for Pro is paused. Pro ends on 1 December unless it's resumed.", JSON.stringify(banners.paused))
  log('…none once that day has passed', banners.over.length === 0)
  log('…and a cancellation ending Pro sooner says that instead', banners.cancelFirst.length === 1 && banners.cancelFirst[0].kind === 'cancelling')

  if (!configured) {
    console.log('(the page checks need VITE_SUPABASE_URL in .env, and were skipped; nothing is sent there)')
  } else {
    // ── The Teams page, as the owner ──────────────────────────────────────────
    await page.evaluate(async F => (await import(F)).mountTeams('owner'), FIXTURE)
    const table = page.locator('table')
    await until(async () => /kim@example\.com/.test((await table.textContent().catch(() => '')) ?? ''))
    const row = email => table.locator('tr').filter({ hasText: email })
    log('the Accounts table says who holds a seat and who observes',
      /Seat/.test(await row('kim@example.com').textContent()) && /Observer/.test(await row('lee@example.com').textContent()))
    log('the owner can take a seat, give one, and take their own (D13)',
      (await row('kim@example.com').getByRole('button', { name: /^Take the seat from/ }).count()) === 1
      && (await row('lee@example.com').getByRole('button', { name: /^Give a seat to/ }).count()) === 1
      && (await row('sam@example.com').getByRole('button', { name: /^Take the seat from/ }).count()) === 1)

    server.calls.length = 0
    await row('kim@example.com').getByRole('button', { name: /^Take the seat from/ }).click()
    log('taking a seat asks the database, for that person and team',
      await until(() => server.calls.some(c => c.seat?.p_user_id === 'u-kim' && c.seat?.p_team_id === 'team' && c.seat?.p_seat === false)))
    log('…and the table shows it', await until(async () => /Observer/.test(await row('kim@example.com').textContent())))

    server.seatRefuse = true
    await row('lee@example.com').getByRole('button', { name: /^Give a seat to/ }).click()
    log('giving a seat when every seat is taken offers a seat more',
      await until(async () => (await page.getByRole('dialog').count()) === 1 && (await page.getByRole('dialog').getByRole('button', { name: 'Add a seat' }).count()) === 1))
    await page.getByRole('dialog').getByRole('button', { name: 'Not now' }).click()
    server.seatRefuse = false

    // Invitations: for a seat, or as an observer.
    await page.getByRole('button', { name: 'Edit' }).first().click()
    log('an observer invitation says so in the list', await until(async () => /As an observer · expires/.test(await body())))
    await page.getByRole('combobox', { name: 'Joins with' }).selectOption('observer')
    await page.getByLabel('Email').fill('new@example.com')
    server.calls.length = 0
    await page.getByRole('button', { name: 'Invite' }).click()
    log('inviting as an observer tells the invitation so',
      await until(() => server.calls.some(c => c.invite?.email === 'new@example.com' && c.invite?.seat === false)), JSON.stringify(server.calls))
    await page.getByRole('combobox', { name: 'Joins with' }).selectOption('seat')
    await page.getByLabel('Email').fill('seat@example.com')
    server.calls.length = 0
    await page.getByRole('button', { name: 'Invite' }).click()
    log('…and for a seat, asks as before (nothing more sent)',
      await until(() => server.calls.some(c => c.invite?.email === 'seat@example.com' && !('seat' in c.invite))), JSON.stringify(server.calls))

    // An admin sees the seats but can't change them.
    server.members = MEMBERS
    await page.evaluate(async F => (await import(F)).mountTeams('admin'), FIXTURE)
    await until(async () => /kim@example\.com/.test((await page.locator('table').textContent().catch(() => '')) ?? ''))
    log('an admin sees who holds a seat, with nothing to change',
      /Observer/.test(await page.locator('table').textContent())
      && (await page.locator('table').getByRole('button', { name: /^(Give a seat to|Take the seat from)/ }).count()) === 0)

    // ── Settings: the number of seats ───────────────────────────────────────
    const openPlan = async plan => {
      server.plan = plan
      await page.evaluate(async F => {
        await (await import(F)).openPlan(async () => (await fetch('https://plan.test/now')).json())
      }, FIXTURE)
    }
    const PRO = { enforced: true, accountType: 'provider', plan: 'pro', isPro: true, seatLimit: 3, seatsHeld: 3, seatsUsed: 4, packs: ['core', 'av'], worker: true }
    server.members = MEMBERS.map(m => ({ ...m, has_seat: true }))

    await openPlan(PRO)
    await page.evaluate(async F => (await import(F)).mountBillingCard('owner'), FIXTURE)
    const seats = page.getByRole('group', { name: 'Seats' })
    log('Settings shows the seats and how many hold them', await until(async () => /3 of 3 held/.test((await seats.textContent().catch(() => '')) ?? '')))
    log('…and no longer sends seat changes to Manage billing', !/number of seats/.test(await body()))

    server.calls.length = 0
    await seats.getByRole('spinbutton', { name: 'Number of seats' }).fill('4')
    log('more seats: the monthly price for them', /\$116 a month from now on/.test(await seats.textContent()))
    await seats.getByRole('button', { name: 'Change seats' }).click()
    log('…go to the billing function as a change of seats, not Checkout or the portal',
      await until(() => server.calls.some(c => c.billing?.action === 'seats' && c.billing?.seats === 4 && c.billing?.teamId === 'team'))
      && !server.calls.some(c => c.billing?.action === 'portal' || c.billing?.action === 'checkout'))
    log('…and say so once the plan shows them',
      await until(async () => (await page.evaluate(async F => (await import(F)).confirmation(), FIXTURE)) === 'The team has 4 seats now.', 10000))

    await openPlan({ ...PRO, seatLimit: 3, seatsHeld: 3 })
    await page.evaluate(async F => (await import(F)).mountBillingCard('owner'), FIXTURE)
    await until(async () => /3 of 3 held/.test((await seats.textContent().catch(() => '')) ?? ''))
    server.calls.length = 0
    await seats.getByRole('spinbutton', { name: 'Number of seats' }).fill('2')
    await seats.getByRole('button', { name: 'Change seats' }).click()
    log('fewer than the people holding seats: the owner picks who becomes an observer, nothing changed yet',
      await until(async () => /Choose who becomes an observer/.test(await seats.textContent()))
      && !server.calls.some(c => c.billing?.action === 'seats' || c.seat))
    const go = seats.getByRole('button', { name: /^Make them an observer and change to 2$/ })
    log('…can\'t go on until exactly that many are picked', await go.isDisabled())
    await seats.getByRole('checkbox', { name: 'kim@example.com' }).check()
    await go.click()
    log('…then they become an observer, and after that the seats come down',
      await until(() => server.calls.some(c => c.billing?.action === 'seats' && c.billing?.seats === 2))
      && server.calls.findIndex(c => c.seat?.p_user_id === 'u-kim' && c.seat?.p_seat === false) >= 0
      && server.calls.findIndex(c => c.seat?.p_user_id === 'u-kim' && c.seat?.p_seat === false)
        < server.calls.findIndex(c => c.billing?.action === 'seats'), JSON.stringify(server.calls))

    await openPlan({ ...PRO, seatLimit: 3, seatsHeld: 3 })
    await page.evaluate(async F => (await import(F)).mountBillingCard('admin'), FIXTURE)
    await until(async () => /3 of 3 held/.test((await seats.textContent().catch(() => '')) ?? ''))
    server.calls.length = 0
    await seats.getByRole('spinbutton', { name: 'Number of seats' }).fill('2')
    await seats.getByRole('button', { name: 'Change seats' }).click()
    log('an admin lowering them is told the owner takes seats away first, and nothing changes',
      await until(async () => /The owner takes seats away first/.test(await seats.textContent()))
      && !server.calls.some(c => c.billing?.action === 'seats' || c.seat))

    await openPlan({ ...PRO, seatLimit: null, seatsHeld: 4 })
    await page.evaluate(async F => (await import(F)).mountBillingCard('owner'), FIXTURE)
    await sleep(300)
    log('a comped team (seats unlimited) has no seats to change', (await page.getByRole('group', { name: 'Seats' }).count()) === 0)
  }

  log('no page errors', pageErrors.length === 0, pageErrors.join(' | '))
} finally {
  await browser.close()
}
