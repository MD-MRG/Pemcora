/**
 * Step E6h: one Free team per person per trade (D11), and the Custom List on Pro,
 * in the app.
 *
 * The rules in Node first; then, in a browser in test mode, the Teams page with a
 * signed-in owner (tests/fixtures/mount-plan-pages.jsx) and the app's own Custom
 * List and Settings pages with the plan said to be Free. The billing function and
 * Stripe are answered here, so nothing reaches the live project or Stripe. The SQL
 * suite proves the rules (0021).
 *
 *   node tests/free-teams-app.mjs        (dev server on 5173)
 *
 * What it holds the app to:
 *   - a second Free team of a kind, refused, offers "Make it on Pro": made for Pro
 *     and straight to Checkout, one seat and the add-ons picked; "Not now" leaves it
 *   - back from Checkout, the app opens on the team that was being paid for, not the
 *     one it was working in; any other time, on the one it was working in
 *   - any other refusal is said as before
 *   - a team with no free inspection because another has it says why, on the usage
 *     line and on the sheet
 *   - the Custom List on Free: Start says "Upgrade to start", the sheet is the
 *     Custom List's, and Settings' Custom List tab offers the upgrade; on Pro, or
 *     with the limits off, as before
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

// ─────────────────────────────────────────────────────────────────────────────
// In Node: the rules
// ─────────────────────────────────────────────────────────────────────────────

const stored = new Map()
globalThis.localStorage = {
  getItem: key => (stored.has(key) ? stored.get(key) : null),
  setItem: (key, value) => stored.set(key, String(value)),
  removeItem: key => stored.delete(key),
}
const ent = await import('../src/lib/entitlements.js')

const plan = (over = {}) => ({
  enforced: true, accountType: 'provider', plan: 'free', isPro: false, visitLimit: 1, visitsUsed: 0,
  packs: ['core', 'av'], worker: true, freeElsewhere: false, ...over,
})
const on = new Date('2026-11-02T00:00:00Z')

const elsewhere = plan({ visitLimit: 0, freeElsewhere: true })
log('no free inspection because another team has it: the usage line says so, not "0 of 0"',
  ent.usageLine(elsewhere, on) === ent.FREE_ELSEWHERE_LINE && /another Free team/.test(ent.FREE_ELSEWHERE_LINE) && !/0 of 0/.test(ent.usageLine(elsewhere, on)))
log('…Start says to upgrade', ent.startNeedsUpgrade(elsewhere, 'maintenance'))
let sheet = ent.visitSheet(elsewhere, 'maintenance', on)
log('…and the sheet says why, offering Pro', sheet.title === 'Another Free team has the free inspection' && sheet.action === 'Upgrade to Pro' && sheet.intent.kind === 'pro', sheet.title)
log('a team with its own inspection is as before', /^0 of 1 free inspection/.test(ent.usageLine(plan(), on)) && ent.visitSheet(plan({ visitsUsed: 1 }), 'maintenance', on).title === "You've used this month's free inspection")

log('the Custom List on Free needs Pro', ent.customNeedsPro(plan()) && ent.startNeedsUpgrade(plan(), 'custom'))
sheet = ent.visitSheet(plan(), 'custom', on)
log('…and its sheet says so, offering Pro, and that nothing done is lost',
  sheet.title === 'Custom lists come with Pro' && sheet.adds.includes('Custom lists') && sheet.intent.kind === 'pro' && /still be finished/.test(sheet.lines.join(' ')), sheet.title)
log('…not on Pro', !ent.customNeedsPro(plan({ isPro: true })) && !ent.startNeedsUpgrade(plan({ isPro: true, visitLimit: null }), 'custom'))
log('…nor with the limits off, nor when nothing is known',
  !ent.customNeedsPro(plan({ enforced: false })) && !ent.customNeedsPro(null) && !ent.startNeedsUpgrade(null, 'custom'))

const asked = []
const went = []
const use = { api: { startCheckout: async (t, ask) => { asked.push({ t, ask }); return { url: 'https://checkout.stripe.test/x' } } }, go: u => went.push(u) }
let r = await ent.payForPro('new-team', ['qld_electrical'], use)
log('a team made for Pro goes to Checkout: one seat and its add-ons',
  r.outcome === 'redirect' && JSON.stringify(asked) === JSON.stringify([{ t: 'new-team', ask: { seats: 1, packs: ['qld_electrical'] } }]) && went[0] === 'https://checkout.stripe.test/x')
r = await ent.payForPro('new-team', undefined, use)
log('…with no add-ons, Pro alone', JSON.stringify(asked.at(-1).ask) === JSON.stringify({ seats: 1, packs: [] }))
r = await ent.payForPro('t', [], { api: { startCheckout: async () => { throw Object.assign(new Error('x'), { code: 'not_set_up' }) } }, go: () => {} })
log('…billing not set up: not yet', r.outcome === 'not-yet')
r = await ent.payForPro('t', [], { api: { startCheckout: async () => { throw new Error('Stripe couldn’t do that just now.') } }, go: () => {} })
log('…any other refusal in its own words', r.outcome === 'refused' && /Stripe couldn’t/.test(r.message))

// Which team Checkout is for, remembered on the way there for the way back.
const paying = () => JSON.parse(stored.get('fc.team.paying') ?? 'null')
await ent.payForPro('pro-team', [], use)
log('going to Checkout remembers the team: made for Pro', paying() === 'pro-team', String(paying()))
await ent.payForAddons('addon-team', ['av'], use)
log('…made with an add-on', paying() === 'addon-team', String(paying()))
await ent.startUpgrade({ kind: 'pro', teamId: 'full-team', seats: 1 }, use)
log('…upgraded from another team', paying() === 'full-team', String(paying()))
await ent.payForPro('refused-team', [], { api: { startCheckout: async () => { throw new Error('no') } }, go: () => {} })
log('…and not when Checkout never opened', paying() === 'full-team', String(paying()))

// ─────────────────────────────────────────────────────────────────────────────
// In a browser
// ─────────────────────────────────────────────────────────────────────────────

async function launch() {
  for (const channel of ['chrome', 'msedge']) {
    try {
      return await chromium.launch({ channel, headless: true })
    } catch {}
  }
  return await chromium.launch({ headless: true })
}

const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*', 'Access-Control-Allow-Methods': '*' }
const server = { calls: [] }
async function backend(route) {
  const req = route.request()
  const url = new URL(req.url())
  if (url.hostname === localhost) return route.continue()
  if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors })
  const reply = (status, body) => route.fulfill({ status, contentType: 'application/json', headers: cors, body: JSON.stringify(body) })
  if (url.hostname.endsWith('stripe.test')) return route.fulfill({ status: 200, contentType: 'text/html', body: '<html><body><h1>Stripe Checkout</h1></body></html>' })
  if (url.pathname === '/functions/v1/billing') {
    const body = JSON.parse(req.postData() ?? '{}')
    server.calls.push(body)
    if (body.action === 'prices') return reply(200, { currency: 'aud', pro: 2900, packs: { av: 1500 } })
    return reply(200, { url: 'https://checkout.stripe.test/c/pay/cs_new' })
  }
  if (url.pathname.endsWith('/rpc/my_teams')) {
    return reply(200, [['team', 'Northpoint'], ['99999999-9999-4999-8999-999999999998', 'Second AV']]
      .map(([team_id, name]) => ({ team_id, name, description: '', invite_code: 'x', role: 'owner', member_count: 1, admin_count: 1 })))
  }
  if (url.pathname.endsWith('/rpc/all_members_overview') || url.pathname.endsWith('/rpc/team_members_list')) return reply(200, [])
  if (url.pathname.endsWith('/rpc/team_entitlements')) return reply(200, server.ent ?? null)
  if (url.pathname.endsWith('/rpc/create_organisation') || url.pathname.endsWith('/rpc/create_organisation_for_pro')) {
    server.calls.push({ rpc: url.pathname.split('/').pop(), body: JSON.parse(req.postData() ?? '{}') })
    return reply(200, { id: 'made', name: 'Made' })
  }
  if (url.pathname === '/rest/v1/team_notices' || url.pathname === '/rest/v1/team_invites') return reply(200, [])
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

  // ── The Custom List on Free, in the app itself (test mode) ────────────────
  const ENT = () =>
    page.evaluate(() => performance.getEntriesByType('resource').map(r => r.name).filter(u => u.includes('/src/lib/entitlements.js')).pop() ?? '/src/lib/entitlements.js')
  const planIs = async over =>
    page.evaluate(async ({ url, over }) => {
      const mod = await import(url)
      await mod.openEntitlements('team', 'user', { getEntitlements: async () => ({
        enforced: true, accountType: 'provider', plan: 'free', isPro: false, visitLimit: 1, visitsUsed: 0,
        packs: ['core', 'av'], worker: true, freeElsewhere: false, ...over }) })
    }, { url: await ENT(), over })

  await page.evaluate(() => {
    localStorage.setItem('fc.clients', JSON.stringify([{ id: 'c1', name: 'Rental Co', locations: [{ id: 'l1', address: '10 Smith St', suburb: 'Toowong',
      city: 'Brisbane', state: 'QLD', postcode: '4066', floors: [{ id: 'f1', label: 'Ground', rooms: [{ id: 'r1', name: 'Lounge', planNumber: '' }] }], visits: [] }] }]))
    // A Custom List built, so its page is the workflow (tests/custom-list.mjs's).
    localStorage.setItem('fc.templates', JSON.stringify({ custom: { mainLabel: 'Main test list',
      tests: [{ id: 't1', label: 'Rack power on', order: 0 }], sections: [] } }))
  })
  await page.goto(BASE + '#/custom-list', { waitUntil: 'networkidle' })
  await page.reload({ waitUntil: 'networkidle' })
  await planIs({})
  await page.locator('tbody tr').filter({ hasText: 'Rental Co' }).click()
  await page.locator('tbody tr').filter({ hasText: '10 Smith St' }).click()
  log('the Custom List on Free: Start says to upgrade',
    await until(async () => (await page.getByRole('button', { name: 'Upgrade to start' }).count()) === 1))
  await planIs({ isPro: true, plan: 'pro', visitLimit: null })
  log('…on Pro it\'s Start, as before', await until(async () => (await page.getByRole('button', { name: /^Start/ }).count()) === 1
    && (await page.getByRole('button', { name: 'Upgrade to start' }).count()) === 0))
  await planIs({ enforced: false })
  log('…and with the limits off', await until(async () => (await page.getByRole('button', { name: 'Upgrade to start' }).count()) === 0))

  // A Free team whose owner has another Free team of the kind.
  await page.goto(BASE + '#/maintenance', { waitUntil: 'networkidle' })
  await planIs({ visitLimit: 0, freeElsewhere: true })
  await page.locator('tbody tr').filter({ hasText: 'Rental Co' }).click()
  await page.locator('tbody tr').filter({ hasText: '10 Smith St' }).click()
  log('no free inspection because another team has it: the site\'s page says why',
    await until(async () => /another Free team of its owner's does this kind of work/.test(await page.locator('main').textContent())))

  // Settings' Custom List tab.
  await page.goto(BASE + '#/settings', { waitUntil: 'networkidle' })
  await planIs({})
  const tab = page.getByRole('button', { name: /^Custom List/ })
  log('Settings: on Free the Custom List tab is marked Pro', await until(async () => /Pro$/.test(((await tab.textContent().catch(() => '')) ?? '').trim())))
  await tab.click()
  log('…and opening it offers the upgrade instead',
    await until(async () => (await page.getByRole('dialog').count()) === 1 && /Custom lists come with Pro/.test(await page.getByRole('dialog').textContent())))
  log('…leaving the list it was on', (await page.getByRole('button', { name: /^Custom List/ }).getAttribute('aria-pressed')) === 'false')
  await page.getByRole('dialog').getByRole('button', { name: 'Not now' }).click()
  await planIs({ isPro: true, plan: 'pro', visitLimit: null })
  await until(async () => !/Pro$/.test(((await tab.textContent()) ?? '').trim()))
  await tab.click()
  log('on Pro the tab opens its list', await until(async () => (await tab.getAttribute('aria-pressed')) === 'true') && (await page.getByRole('dialog').count()) === 0)
  await planIs({})
  log('…and dropping to Free with it open puts it away, showing another list',
    await until(async () => (await tab.getAttribute('aria-pressed')) === 'false')
    && (await page.locator('button[aria-pressed="true"]').filter({ hasText: /^(?!Custom List)/ }).count()) >= 1)
  await page.evaluate(() => {
    localStorage.removeItem('fc.clients')
    localStorage.removeItem('fc.templates')
  })

  if (!configured) {
    console.log('(the Teams page checks need VITE_SUPABASE_URL in .env, and were skipped; nothing is sent there)')
  } else {
    // ── What the real api.js does ───────────────────────────────────────────
    await page.goto(BASE, { waitUntil: 'networkidle' })
    server.ent = { enforced: true, is_pro: false, visit_limit: 0, free_elsewhere: true }
    let e = await page.evaluate(async () => (await import('/src/lib/api.js')).getEntitlements('team'))
    log('api.js: the plan read says when another team has the free inspection', e.freeElsewhere === true && e.visitLimit === 0, JSON.stringify(e))
    server.ent = { enforced: true, is_pro: false, visit_limit: 1 }
    e = await page.evaluate(async () => (await import('/src/lib/api.js')).getEntitlements('team'))
    log('api.js: …and nothing said is no', e.freeElsewhere === false)
    server.calls.length = 0
    await page.evaluate(async () => (await import('/src/lib/api.js')).createOrganisation({ name: 'A', accountType: 'provider', packId: 'av', forPro: true }))
    await page.evaluate(async () => (await import('/src/lib/api.js')).createOrganisation({ name: 'B', accountType: 'provider', packId: 'av' }))
    log('api.js: made for Pro asks create_organisation_for_pro, with the same six arguments; otherwise create_organisation',
      server.calls[0]?.rpc === 'create_organisation_for_pro' && server.calls[0]?.body?.p_name === 'A' && server.calls[0]?.body?.p_pack_id === 'av'
      && Object.keys(server.calls[0]?.body ?? {}).length === 6 && server.calls[1]?.rpc === 'create_organisation', JSON.stringify(server.calls))

    // ── The Teams page: a second Free team of a kind ────────────────────────
    await page.goto(BASE, { waitUntil: 'networkidle' })
    await page.evaluate(async F => (await import(F)).mountTeams('owner'), FIXTURE)
    await until(async () => (await page.getByLabel('Team name').count()) > 0)
    const made = () => page.evaluate(() => window.__created)
    const makeTeam = async () => {
      await page.getByLabel('Team name').first().fill('Second AV')
      // The choices: AV integration, Continue, then Create team with no add-on. After a
      // refusal they stay on the last screen.
      if ((await page.getByRole('button', { name: 'Create team' }).count()) === 0) {
        await page.getByLabel('AV integration').check()
        await page.getByRole('button', { name: 'Continue' }).click()
      }
      await page.getByRole('button', { name: 'Create team' }).click()
    }
    await page.evaluate(() => {
      window.__answer = { error: { message: 'You already have a Free AV team. Each person has one Free team per kind of work: upgrade that one, or make this one on Pro.', code: 'PT402', hint: 'one_free_team' } }
    })
    await makeTeam()
    log('a second Free AV team: the refusal in words, offering to make it on Pro',
      await until(async () => /You already have a Free AV team/.test(await page.locator('body').textContent())
        && (await page.getByRole('button', { name: 'Make it on Pro' }).count()) === 1), JSON.stringify(await made()))
    log('…with what Pro costs here', /one seat at \$29 a month/.test(await page.locator('body').textContent()))
    await page.getByRole('button', { name: 'Not now' }).click()
    log('"Not now" leaves it, nothing made', (await page.getByRole('button', { name: 'Make it on Pro' }).count()) === 0 && (await made()).length === 1)

    await makeTeam()
    await until(async () => (await page.getByRole('button', { name: 'Make it on Pro' }).count()) === 1)
    // The browser leaves for Checkout at once, so what's made is passed out as it happens.
    const noted = []
    await page.exposeFunction('__note', d => noted.push(d))
    await page.evaluate(() => {
      window.__answer = { data: { id: '99999999-9999-4999-8999-999999999998' } }
      const list = window.__created
      list.push = (...a) => {
        a.forEach(d => window.__note(JSON.parse(JSON.stringify(d))))
        return Array.prototype.push.apply(list, a)
      }
    })
    server.calls.length = 0
    await page.getByRole('button', { name: 'Make it on Pro' }).click()
    log('"Make it on Pro": the same choice again, for Pro',
      await until(async () => noted.length === 1 && noted[0].forPro === true && noted[0].name === 'Second AV' && noted[0].packId === 'av'),
      JSON.stringify(noted))
    log('…then straight to Checkout for that team, one seat',
      await until(() => server.calls.some(c => c.action === 'checkout' && c.teamId === '99999999-9999-4999-8999-999999999998' && c.seats === 1)), JSON.stringify(server.calls))
    log('…and the browser goes there', await until(() => page.url().includes('checkout.stripe.test')), page.url())

    // Back from Checkout: on the team paid for, though the app was working in Northpoint.
    const opensOn = async search => {
      await page.goto(BASE + search, { waitUntil: 'networkidle' })
      await page.evaluate(async F => (await import(F)).mountOpenTeam(), FIXTURE)
      const name = page.getByTestId('open-team')
      await until(async () => (await name.count()) === 1 && !!(await name.textContent()))
      return await name.textContent()
    }
    await page.goto(BASE, { waitUntil: 'networkidle' })
    await page.evaluate(() => localStorage.setItem('fc.team.active', JSON.stringify('team')))
    let open = await opensOn('')
    log('opened again without paying (the browser\'s Back), the app is still on the team it was working in', open === 'Northpoint', open)
    open = await opensOn('?billing=cancelled')
    log('back from a cancelled Checkout, it opens on the team that was being paid for', open === 'Second AV', open)
    await page.evaluate(() => localStorage.setItem('fc.team.active', JSON.stringify('team')))
    open = await opensOn('?billing=done')
    log('…and back from paying', open === 'Second AV', open)
    open = await opensOn('')
    log('…and it stays the team the app is working in', open === 'Second AV', open)
    await page.evaluate(() => {
      localStorage.removeItem('fc.team.active')
      localStorage.removeItem('fc.team.paying')
    })
    open = await opensOn('?billing=done')
    log('with nothing remembered (paid on another device), it opens as usual', open === 'Northpoint', open)

    // Any other refusal: as before, no offer.
    await page.goto(BASE, { waitUntil: 'networkidle' })
    await page.evaluate(async F => (await import(F)).mountTeams('owner'), FIXTURE)
    await until(async () => (await page.getByLabel('Team name').count()) > 0)
    await page.evaluate(() => { window.__answer = { error: { message: 'Something else went wrong', code: 'P0001', hint: null } } })
    await makeTeam()
    log('any other refusal is said as before, with no Pro offer',
      await until(async () => /Something else went wrong/.test(await page.locator('body').textContent()))
      && (await page.getByRole('button', { name: 'Make it on Pro' }).count()) === 0)
  }

  log('no page errors', pageErrors.length === 0, pageErrors.join(' | '))
} finally {
  await browser.close()
}
