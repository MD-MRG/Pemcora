/**
 * Step E1d: paying, in the app.
 *
 * In a browser in test mode. The billing function (E1c) is answered here, and so
 * are Stripe's own pages, so nothing reaches Stripe or the live project. The
 * upgrade sheet, the billing card and sign-up are mounted with a signed-in person
 * (tests/fixtures/mount-plan-pages.jsx); coming back from Stripe is played in the
 * app itself.
 *
 *   node tests/billing-app.mjs [screenshot dir]     (dev server on 5173)
 *
 * What it holds the app to:
 *   - startUpgrade(): Pro by the seat, a pack with Pro unless the team has it,
 *     a pack added to a live subscription, seats and managing in the portal, and
 *     each refusal in words; the team it's for, even another one
 *   - back from Stripe: done waits for the plan and says so; cancelled says
 *     nothing was charged; the word comes off the address
 *   - the billing card: owners and admins only, the plan, prices from Stripe,
 *     Upgrade with seats, Manage billing, packs to add, picks from sign-up
 *   - the upgrade sheet goes to Checkout
 *   - sign-up: add-ons show their prices and lead to Checkout for the new team
 *   - a declined card (E4b): the banner's "Update the card" opens the portal, for
 *     owners and admins only; everyone else is told who can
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

const TEAM = '99999999-9999-4999-8999-999999999999'
const CHECKOUT = 'https://checkout.stripe.test/c/pay/cs_test_1'
const PORTAL = 'https://billing.stripe.test/p/session/bps_1'
const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*', 'Access-Control-Allow-Methods': '*' }
const server = { calls: [], missing: false, refuse: null, portalRefuse: null, wanted: ['av'] }
const PRICES = { currency: 'aud', pro: 2900, packs: { av: 1500, vic_rental: 1500, qld_electrical: 1500, electrical_general: 1500 } }

async function backend(route) {
  const req = route.request()
  const url = new URL(req.url())
  if (url.hostname === localhost) return route.continue()
  if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors })
  const reply = (status, body) => route.fulfill({ status, contentType: 'application/json', headers: cors, body: JSON.stringify(body) })
  if (url.hostname.endsWith('stripe.test')) {
    return route.fulfill({ status: 200, contentType: 'text/html', body: '<html><body><h1>Stripe</h1></body></html>' })
  }
  if (url.pathname === '/functions/v1/billing') {
    const body = JSON.parse(req.postData() ?? '{}')
    server.calls.push(body)
    if (server.missing) return reply(404, { code: 'NOT_FOUND', message: 'Requested function was not found' })
    if (body.action === 'prices') return reply(200, PRICES)
    if (body.action === 'portal') return server.portalRefuse ? reply(400, server.portalRefuse) : reply(200, { url: PORTAL })
    if (server.refuse) return reply(400, server.refuse)
    return reply(200, { url: CHECKOUT })
  }
  if (url.pathname === '/rest/v1/teams' && req.method() === 'GET') {
    const one = (req.headers().accept ?? '').includes('vnd.pgrst.object')
    return reply(200, one ? { addons_wanted: server.wanted } : [{ addons_wanted: server.wanted }])
  }
  return route.abort()
}

const FREE = { enforced: false, accountType: 'provider', plan: 'free', isPro: false, seatLimit: 1, seatsUsed: 2, visitLimit: 1, visitsUsed: 0, packs: ['core', 'qld_electrical'], starterPack: 'qld_electrical', starterInUse: true }
const PRO = { ...FREE, plan: 'pro', isPro: true, seatLimit: 3 }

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

  // The app's own copy of entitlements.js, so the fixture and the test share it.
  const ENT = () => performance.getEntriesByType('resource').map(r => r.name).filter(u => u.includes('/src/lib/entitlements.js')).pop() ?? '/src/lib/entitlements.js'
  const openTeam = async (plan, team = TEAM) =>
    page.evaluate(
      async ({ url, team, plan }) => {
        const mod = await import(url)
        window.__plan = plan
        await mod.openEntitlements(team, 'user', { getEntitlements: async () => window.__plan })
      },
      { url: await page.evaluate(ENT), team, plan },
    )

  // ── startUpgrade(), with stand-ins for the billing function and the browser ──
  const upgrade = async (plan, intent, answers) =>
    page.evaluate(
      async ({ url, team, plan, intent, answers }) => {
        const mod = await import(url)
        window.__plan = plan
        await mod.openEntitlements(team, 'user', { getEntitlements: async () => window.__plan })
        const asked = []
        const went = []
        const use = {
          api: {
            startCheckout: async (t, ask) => {
              asked.push({ checkout: t, ask })
              const a = answers.checkout
              if (a?.error) throw Object.assign(new Error(a.error), { code: a.code })
              if (a?.added) window.__plan = { ...window.__plan, packs: [...window.__plan.packs, ...a.added] }
              return a ?? { url: 'https://checkout.stripe.test/x' }
            },
            openBillingPortal: async t => {
              asked.push({ portal: t })
              return { url: 'https://billing.stripe.test/y' }
            },
            changeSeats: async (t, seats) => {
              asked.push({ seats: t, n: seats })
              const a = answers.seats
              if (a?.error) throw Object.assign(new Error(a.error), { code: a.code })
              window.__plan = { ...window.__plan, seatLimit: seats }
              return { seats }
            },
          },
          go: u => went.push(u),
        }
        const res = await mod.startUpgrade(intent, use)
        return { res, asked, went, confirmation: mod.upgradeConfirmation() }
      },
      { url: await page.evaluate(ENT), team: TEAM, plan, intent, answers },
    )

  let r = await upgrade(FREE, { kind: 'pro' }, {})
  log('Pro: Checkout for the team, as many seats as it has people', r.res.outcome === 'redirect' && JSON.stringify(r.asked) === JSON.stringify([{ checkout: TEAM, ask: { seats: 2, packs: [] } }]) && r.went[0] === 'https://checkout.stripe.test/x', JSON.stringify(r))
  r = await upgrade(FREE, { kind: 'pro', seats: 5 }, {})
  log('…or the seats chosen', r.asked[0]?.ask?.seats === 5)
  r = await upgrade(FREE, { kind: 'pack', packId: 'av' }, {})
  log('a pack, on Free: with Pro\'s seats (D2)', JSON.stringify(r.asked[0]?.ask) === JSON.stringify({ seats: 2, packs: ['av'] }))
  r = await upgrade(PRO, { kind: 'pack', packId: 'av' }, { checkout: { added: ['av'] } })
  log('a pack, on Pro: the pack alone, added to the subscription', JSON.stringify(r.asked[0]?.ask) === JSON.stringify({ packs: ['av'] }) && r.res.outcome === 'added' && r.went.length === 0)
  log('…waits for the plan to show it, and says so', /AV maintenance and commissioning added\./.test(r.confirmation ?? ''), r.confirmation)
  r = await upgrade(PRO, { kind: 'seats', seats: 4 }, {})
  log('E6f: seats change in Pemcora, not the portal: 4, waited for and said',
    r.res.outcome === 'added' && JSON.stringify(r.asked) === JSON.stringify([{ seats: TEAM, n: 4 }]) && r.went.length === 0
    && /The team has 4 seats now\./.test(r.confirmation ?? ''), JSON.stringify(r))
  r = await upgrade(PRO, { kind: 'seats' }, {})
  log('E6f: …with no number, it says where to choose one, and asks nothing', r.res.outcome === 'refused' && r.asked.length === 0 && /Plan and billing/.test(r.res.message))
  r = await upgrade(PRO, { kind: 'seats', seats: 5 }, { seats: { error: 'The card was declined, so nothing was added. Update the card in Manage billing, then try again.', code: 'card_declined' } })
  log('E6f: …a declined card says so, in its own words', r.res.outcome === 'refused' && /card was declined/.test(r.res.message))
  r = await upgrade(PRO, { kind: 'manage' }, {})
  log('managing: the customer portal', r.asked[0]?.portal === TEAM)
  r = await upgrade(PRO, { kind: 'pro' }, { checkout: { error: 'This team is on Pro already.', code: 'already_subscribed' } })
  log('on Pro already: the portal instead', r.res.outcome === 'redirect' && r.asked.at(-1)?.portal === TEAM)
  r = await upgrade(FREE, { kind: 'pro' }, { checkout: { error: 'Upgrading isn’t available yet.', code: 'not_set_up' } })
  log('billing not set up: not yet', r.res.outcome === 'not-yet' && r.went.length === 0)
  r = await upgrade(FREE, { kind: 'pro' }, { checkout: { error: 'Only the team’s owners and admins can manage billing.', code: 'not_admin' } })
  log('any other refusal, in its own words', r.res.outcome === 'refused' && /owners and admins/.test(r.res.message))
  r = await upgrade(FREE, { kind: 'pro', teamId: 'other-team' }, {})
  log('for another team (a full team being moved into): that team', r.asked[0]?.checkout === 'other-team')

  // ── Back from Stripe ─────────────────────────────────────────────────────
  const back = async (search, plans) =>
    page.evaluate(
      async ({ url, search, plans }) => {
        const mod = await import(url)
        let i = 0
        await mod.openEntitlements('t', 'user', { getEntitlements: async () => plans[Math.min(i++, plans.length - 1)] })
        const replaced = []
        const loc = { search, pathname: '/pemcora/', hash: '#/settings' }
        const history = { state: null, replaceState: (s, t, u) => replaced.push(u) }
        const word = await mod.handleBillingReturn(loc, history, { tries: 3, every: 10 })
        return { word, replaced, confirmation: mod.upgradeConfirmation() }
      },
      { url: await page.evaluate(ENT), search, plans },
    )
  r = await back('?billing=cancelled', [FREE])
  log('cancelled: says nothing was charged', r.word === 'cancelled' && /Checkout was cancelled\. Nothing was charged\./.test(r.confirmation))
  log('…and the word comes off the address, the page kept', JSON.stringify(r.replaced) === '["/pemcora/#/settings"]')
  r = await back('?billing=done&x=1', [FREE, FREE, FREE, PRO])
  log('done: waits for the plan, then says Pro', r.word === 'done' && /You're on Pro\./.test(r.confirmation ?? ''), r.confirmation)
  log('…leaving the rest of the address', JSON.stringify(r.replaced) === '["/pemcora/?x=1#/settings"]')
  r = await back('?billing=done', [FREE])
  log('done but not confirmed yet: says it\'s being confirmed', /being confirmed/.test(r.confirmation ?? ''))
  r = await back('?other=1', [FREE])
  log('any other address: nothing', r.word === null && r.replaced.length === 0)

  log('prices read as dollars', await page.evaluate(async url => {
    const { priceText } = await import(url)
    return priceText(2900) === '$29' && priceText(1550) === '$15.50' && priceText(null) === null
  }, await page.evaluate(ENT)))

  if (!configured) {
    console.log('(the page checks need VITE_SUPABASE_URL in .env, and were skipped; nothing is sent there)')
  } else {
    // ── The billing card ────────────────────────────────────────────────────
    await page.evaluate(async F => (await import(F)).mountBillingCard('member'), FIXTURE)
    await openTeam(FREE)
    await sleep(300)
    log('a member who isn\'t an owner or admin sees no billing card', (await page.getByRole('region', { name: 'Plan and billing' }).count()) === 0)

    server.calls.length = 0
    await page.evaluate(async F => (await import(F)).mountBillingCard('owner'), FIXTURE)
    await openTeam(FREE)
    const card = page.getByRole('region', { name: 'Plan and billing' })
    log('an owner sees the plan', await until(async () => /Free: one person and one inspection a month\./.test((await card.textContent()) ?? '')))
    log('…Pro\'s price from Stripe, for the seats it has', await until(async () => /\$29 a seat a month · \$58 a month for 2 seats/.test(await card.textContent())))
    log('…packs it can add, with prices, and its pick from sign-up', /AV maintenance and commissioning/.test(await card.textContent()) && /\$15 a month · Picked when the team was made/.test(await card.textContent()))
    await card.getByLabel('Seats').fill('3')
    log('changing the seats changes the total', await until(async () => /\$87 a month for 3 seats/.test(await card.textContent())))
    await page.screenshot({ path: `${DIR}/billing-card.png` })
    server.calls.length = 0
    await card.getByRole('button', { name: 'Upgrade to Pro' }).click()
    log('Upgrade to Pro goes to Stripe\'s Checkout', await until(async () => page.url() === CHECKOUT), page.url())
    const asked = server.calls.find(c => c.action === 'checkout')
    log('…for this team, 3 seats, back to the app', asked?.teamId === TEAM && asked?.seats === 3 && JSON.stringify(asked?.packs) === '[]' && typeof asked?.appUrl === 'string')

    await page.goto(BASE, { waitUntil: 'networkidle' })
    server.calls.length = 0
    await page.evaluate(async F => (await import(F)).mountBillingCard('admin'), FIXTURE)
    await openTeam(PRO)
    await until(async () => (await page.getByRole('button', { name: 'Manage billing' }).count()) === 1)
    log('on Pro: the plan and its seats', /Pro, 3 seats\./.test(await page.getByRole('region', { name: 'Plan and billing' }).textContent()))
    await page.getByRole('button', { name: 'Manage billing' }).click()
    log('Manage billing opens Stripe\'s portal for the team', await until(async () => page.url() === PORTAL) && server.calls.some(c => c.action === 'portal' && c.teamId === TEAM))

    await page.goto(BASE, { waitUntil: 'networkidle' })
    server.missing = true
    await page.evaluate(async F => (await import(F)).mountBillingCard('owner'), FIXTURE)
    await openTeam(FREE)
    log('billing not set up: the card says so', await until(async () => /Paying for Pro isn’t open yet\./.test(await body())))
    await page.getByRole('button', { name: 'Upgrade to Pro' }).click()
    log('…and Upgrade says it too, staying here', await until(async () => (await page.getByText('Paying for Pro isn’t open yet.').count()) === 2) && page.url().startsWith(BASE))
    server.missing = false

    // ── A declined card: the banner's link (E4b) ─────────────────────────
    const DECLINED = { ...PRO, pastDueUntil: new Date(Date.now() + 4 * 86400e3).toISOString() }
    const banner = () => page.getByRole('status').filter({ hasText: "didn't go through" })
    const cardButton = () => page.getByRole('button', { name: 'Update the card' })

    await page.goto(BASE, { waitUntil: 'networkidle' })
    await page.evaluate(async F => (await import(F)).mountPlanBanners('member'), FIXTURE)
    await openTeam(DECLINED)
    log('a declined card: a member sees the banner with its deadline',
      await until(async () => /Update the card by \d+ \w+, or this team moves to the Free plan\./.test((await banner().textContent()) ?? '')))
    log('…without the button, told who can update it',
      (await cardButton().count()) === 0 && /An owner or admin of the team can update it\./.test(await banner().textContent()))

    for (const role of ['owner', 'admin']) {
      await page.goto(BASE, { waitUntil: 'networkidle' })
      server.calls.length = 0
      await page.evaluate(async ({ F, role }) => (await import(F)).mountPlanBanners(role), { F: FIXTURE, role })
      await openTeam(DECLINED)
      await until(async () => (await cardButton().count()) === 1)
      log(`an ${role} gets "Update the card"`, (await cardButton().count()) === 1 && !/An owner or admin/.test(await banner().textContent()))
      if (role === 'owner') await page.screenshot({ path: `${DIR}/declined-card-banner.png` })
      await cardButton().click()
      log("…which opens Stripe's portal for the team", await until(async () => page.url() === PORTAL)
        && server.calls.length === 1 && server.calls[0].action === 'portal' && server.calls[0].teamId === TEAM, JSON.stringify(server.calls))
    }

    await page.goto(BASE, { waitUntil: 'networkidle' })
    server.missing = true
    await page.evaluate(async F => (await import(F)).mountPlanBanners('owner'), FIXTURE)
    await openTeam(DECLINED)
    await until(async () => (await cardButton().count()) === 1)
    await cardButton().click()
    log('billing not set up: says so, staying here', await until(async () => /Updating the card isn’t open yet\./.test(await banner().textContent())) && page.url().startsWith(BASE))
    log('…and the button can be pressed again', await cardButton().isEnabled())
    server.missing = false

    server.portalRefuse = { error: 'This team hasn’t paid for anything yet, so there’s nothing to manage.', code: 'no_customer' }
    await cardButton().click()
    log('a refusal is said in its own words', await until(async () => /nothing to manage/.test(await banner().textContent())) && page.url().startsWith(BASE))
    server.portalRefuse = null

    await page.goto(BASE, { waitUntil: 'networkidle' })
    await page.evaluate(async F => (await import(F)).mountPlanBanners('owner'), FIXTURE)
    await openTeam(PRO)
    await sleep(300)
    log('paying normally: no banner, no button', (await banner().count()) === 0 && (await cardButton().count()) === 0)
    await openTeam({ ...DECLINED, pastDueUntil: new Date(Date.now() - 3600e3).toISOString() })
    await sleep(300)
    log('past the deadline: neither', (await banner().count()) === 0 && (await cardButton().count()) === 0)

    // ── The upgrade sheet ─────────────────────────────────────────────────
    server.calls.length = 0
    await page.evaluate(async ({ F, plan }) => (await import(F)).mountSheet('owner', plan), { F: FIXTURE, plan: { ...FREE, packs: ['core', 'av'], enforced: true, visitsUsed: 1 } })
    await openTeam({ ...FREE, packs: ['core', 'av'] })
    await page.getByRole('button', { name: 'Upgrade to Pro' }).click()
    log('the upgrade sheet\'s Upgrade to Pro goes to Checkout', await until(async () => page.url() === CHECKOUT))
    log('…for Pro, by the seat', server.calls.find(c => c.action === 'checkout')?.seats === 2)

    await page.goto(BASE, { waitUntil: 'networkidle' })
    server.calls.length = 0
    await page.evaluate(async ({ F, plan }) => (await import(F)).mountSheet('owner', plan), { F: FIXTURE, plan: { ...FREE, enforced: true } })
    await openTeam(FREE)
    await page.getByRole('button', { name: /^Add AV/ }).click()
    log('a missing pack\'s sheet buys that pack, with Pro', await until(async () => page.url() === CHECKOUT) && JSON.stringify(server.calls.find(c => c.action === 'checkout')?.packs) === '["av"]')

    // ── Sign-up ──────────────────────────────────────────────────────────
    await page.goto(BASE, { waitUntil: 'networkidle' })
    server.calls.length = 0
    await page.evaluate(async F => (await import(F)).mountTeamSetup({ allOpen: true }), FIXTURE)
    await page.getByRole('radio', { name: /^Electrical work/ }).check()
    await page.getByRole('combobox').selectOption('VIC')
    await page.getByRole('button', { name: 'Continue', exact: true }).click()
    log('sign-up shows each add-on\'s price', await until(async () => /AV maintenance and commissioning\$15 a month/.test(await body())))
    await page.getByRole('checkbox', { name: /AV maintenance/ }).check()
    log('…and says add-ons come with Pro and go to Checkout', /Add-ons come with Pro, at \$29 a seat a month\. Once the team is made you'll go to checkout/.test(await body()))
    await page.screenshot({ path: `${DIR}/billing-signup.png` })
    await page.evaluate(team => {
      window.__answer = { data: { id: team } }
    }, TEAM)
    await page.getByRole('button', { name: 'Create team', exact: true }).click()
    log('making the team with an add-on goes to Checkout for it', await until(async () => page.url() === CHECKOUT))
    const signup = server.calls.find(c => c.action === 'checkout')
    log('…for the new team: one seat and the add-on', signup?.teamId === TEAM && signup?.seats === 1 && JSON.stringify(signup?.packs) === '["av"]', JSON.stringify(signup))

    await page.goto(BASE, { waitUntil: 'networkidle' })
    server.missing = true
    server.calls.length = 0
    await page.evaluate(async F => (await import(F)).mountTeamSetup({ allOpen: true }), FIXTURE)
    await page.getByRole('radio', { name: /^Electrical work/ }).check()
    await page.getByRole('combobox').selectOption('VIC')
    await page.getByRole('button', { name: 'Continue', exact: true }).click()
    await page.getByRole('checkbox', { name: /AV maintenance/ }).check()
    log('with billing not set up, add-ons are only noted', /Add-ons aren't on sale yet/.test(await body()) && !/\$15 a month/.test(await body()))
    await page.evaluate(team => {
      window.__answer = { data: { id: team } }
    }, TEAM)
    await page.getByRole('button', { name: 'Create team', exact: true }).click()
    await sleep(500)
    log('…and the team is made without going anywhere', !server.calls.some(c => c.action === 'checkout') && page.url().startsWith(BASE))
    server.missing = false

    // ── Back from Stripe, in the app itself ──────────────────────────────
    await page.goto(`${BASE}?billing=cancelled#/settings`, { waitUntil: 'networkidle' })
    await openTeam(FREE)
    log('back from a cancelled Checkout, the app says nothing was charged', await until(async () => /Checkout was cancelled\. Nothing was charged\./.test(await body())))
    log('…and the address is the page again', await until(async () => !page.url().includes('billing=')) && page.url().endsWith('#/settings'), page.url())
  }
} catch (e) {
  log('suite threw before finishing', false, e.message)
} finally {
  log('no page errors along the way', pageErrors.length === 0, pageErrors.slice(0, 3).join(' | '))
  await browser.close()
}
