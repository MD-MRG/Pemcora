/**
 * Step E6f (part a): an observer in the app.
 *
 * A member without a seat (E6e, M.D.'s note in 2.7) reads the team's work and
 * changes nothing. The database refuses their writes (0020); this holds the app to
 * saying so, rather than offering what would be refused.
 *
 * The rules run in Node first. Then the real screens, in a browser, against the
 * stand-in database (tests/fake-server.mjs), as tests/entitlements.mjs does.
 *
 *   node tests/observers.mjs        (dev server on 5173)
 *
 * What it holds the app to:
 *   - the plan read says who may work; not knowing means yes, and a database
 *     without 0020 (nothing said) means a seat, as before
 *   - a refusal with PT403 / hint observer is its own kind, never "upgrade"
 *   - an observer sees a line saying so above every page, no New or Edit Client,
 *     and a visit page with nothing to start, finish, export, send or reopen,
 *     rooms and the whole-site step read-only, and the equipment listed but not
 *     editable
 *   - a visit an observer's device started anyway is kept, "Not saved", saying
 *     why, and nothing else stops saving
 *   - a member with a seat sees none of it
 */
import { chromium } from 'playwright-core'
import { testContext } from './harness.mjs'
import { FakeServer } from './fake-server.mjs'

const BASE = process.env.PEMCORA_BASE ?? 'http://localhost:5173/'

const log = (k, v, extra = '') => console.log(`${v ? 'PASS' : 'FAIL'}  ${k}${extra ? ' — ' + extra : ''}`)
const sleep = ms => new Promise(r => setTimeout(r, ms))
async function until(check, timeout = 6000) {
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
const { classifySaveError } = await import('../src/lib/saveErrors.js')

const plan = (over = {}) => ({
  enforced: true, accountType: 'provider', plan: 'pro', isPro: true, visitLimit: null, visitsUsed: 0,
  packs: ['core', 'av'], pastDueUntil: null, cancelAt: null, worker: true, hasSeat: true, ...over,
})

log('a member with a seat may work', ent.canWork(plan()))
log('an observer may not', !ent.canWork(plan({ worker: false })))
log('not knowing means yes: the database has the last word', ent.canWork(null))
log('nothing said (a database without 0020) means yes', ent.canWork(plan({ worker: undefined })))
log('an observer gets the line above every page',
  ent.planBanners(plan({ worker: false }))[0]?.kind === 'observer' && /observer/.test(ent.planBanners(plan({ worker: false }))[0]?.title))
log('…and a member with a seat doesn\'t', ent.planBanners(plan()).length === 0)
log('the line says what to do', /Ask the owner for a seat/.test(ent.OBSERVER_LINE))


log('a refusal for want of a seat is its own kind',
  classifySaveError({ code: 'PT403', message: 'x', hint: 'observer', details: null }) === 'observer')
log('…by its code alone', classifySaveError({ code: 'PT403', message: 'x', hint: null, details: null }) === 'observer')
log('…or its hint alone', classifySaveError({ code: 'P0001', message: 'x', hint: 'observer', details: null }) === 'observer')
log('…and never taken for the plan\'s', classifySaveError({ code: 'PT402', message: 'x', hint: 'upgrade', details: null }) === 'upgrade')

// ─────────────────────────────────────────────────────────────────────────────
// In a browser: the real screens
// ─────────────────────────────────────────────────────────────────────────────

async function launch() {
  for (const channel of ['chrome', 'msedge']) {
    try {
      return await chromium.launch({ channel, headless: true })
    } catch {}
  }
  return await chromium.launch({ headless: true })
}

const browser = await launch()
const pageErrors = []
const localhost = new URL(BASE).hostname

async function newDevice(server) {
  const ctx = await testContext(browser, { viewport: { width: 1280, height: 900 } })
  await ctx.exposeFunction('__fake', (name, args) => server.call(name, args))
  await ctx.route('**/*', route => {
    const host = new URL(route.request().url()).hostname
    return host === localhost ? route.continue() : route.abort()
  })
  return ctx
}

async function connect(page) {
  await page.evaluate(async () => {
    const loaded = path =>
      performance.getEntriesByType('resource').map(e => e.name).filter(url => url.includes(path)).pop() ?? path
    const cache = await import(loaded('/src/lib/cache.js'))
    const entitlements = await import(loaded('/src/lib/entitlements.js'))
    const { supabaseAdapter } = await import(loaded('/src/lib/adapters/supabase.js'))
    const { deviceCopies } = await import(loaded('/src/lib/offlineStore.js'))
    const source = new Proxy({}, {
      get: (_, name) => async (...args) => {
        if (!navigator.onLine) throw { code: '', message: 'TypeError: Failed to fetch' }
        const { data, error } = await window.__fake(name, args)
        if (error) throw error.thrown ? Object.assign(new Error(error.message), error) : error
        return data
      },
    })
    cache.resetCache()
    await cache.hydrate(supabaseAdapter('team', 'user', source), { device: deviceCopies('user', 'team') })
    await entitlements.openEntitlements('team', 'user', source)
    window.__plan = entitlements
    window.__cache = cache
  })
}

async function open(ctx, address = '#/') {
  const page = await ctx.newPage()
  page.on('pageerror', e => pageErrors.push(e.message))
  await page.goto(BASE + address, { waitUntil: 'networkidle' })
  await connect(page)
  return page
}

const navLabels = page => page.locator('nav[aria-label="Main"] a').allTextContents()
const mainText = page => page.locator('main').textContent()
const bodyText = page => page.locator('body').textContent()
const button = (page, name) => page.getByRole('button', { name })

async function goToSite(page) {
  await page.locator('nav a').filter({ hasText: 'Settings' }).click()
  await page.locator('nav a').filter({ hasText: 'Preventative Maintenance' }).click()
  await page.locator('tbody tr').filter({ hasText: 'Equinix' }).click()
  await page.locator('tbody tr').filter({ hasText: '8 Grand Avenue' }).click()
}

try {
  // ── An observer ───────────────────────────────────────────────────────────
  {
    const server = new FakeServer()
    server.seedClient()
    server.plan = { enforced: true, isPro: true, plan: 'pro', worker: false, hasSeat: false }
    const ctx = await newDevice(server)
    const page = await open(ctx)

    log('the line above every page says they\'re an observer, and what to do',
      await until(async () => /You're an observer in this team.*Ask the owner for a seat/.test(await bodyText(page))))
    const line = page.getByRole('status').filter({ hasText: /You're an observer/ }).first()
    log('…as information, not a stop-and-fix warning',
      /border-navy/.test((await line.getAttribute('class')) ?? '') && !/border-fail/.test((await line.getAttribute('class')) ?? ''))
    const labels = await navLabels(page)
    log('the menu has no New Client or Edit Client, and keeps the rest',
      !labels.includes('New Client') && !labels.includes('Edit Client') && labels.includes('Preventative Maintenance'), labels.join(' | '))

    await goToSite(page)
    log('a site with no visit: nothing to start', (await button(page, /^(Start PM|Start new visit|Upgrade to start)$/).count()) === 0)
    log('…no room to add', (await button(page, /Add room/).count()) === 0)
    log('…and the page says why', /You're an observer/.test(await mainText(page)))
    await page.close()

    // A visit in progress, from someone with a seat: the observer can look, not touch.
    server.plan = { worker: true }
    const worker = await open(ctx)
    await goToSite(worker)
    await button(worker, /^Start PM$/).click()
    await until(() => server.visits.size === 1)
    await worker.close()
    server.plan = { enforced: true, isPro: true, plan: 'pro', worker: false, hasSeat: false }

    const look = await open(ctx)
    await goToSite(look)
    log('an open visit shows as in progress, with only a way to look',
      await until(async () => /in progress/i.test(await mainText(look))) && (await button(look, /^View progress$/).count()) === 1)
    log('…no Finish, Export, Send or Reopen',
      (await button(look, /^(Finish visit|Export report|Export PDF|Send report|Reopen for editing|Continue)$/).count()) === 0)
    log('…and no technician box to type in', (await look.getByRole('textbox', { name: 'Technician' }).count()) === 0)
    await button(look, /^View progress$/).click()
    log('its rooms open read-only, saying why',
      await until(async () => /You're an observer/.test(await mainText(look))) && (await button(look, /Reopen for editing/).count()) === 0)
    log('…not that the visit is finished (it isn\'t)',
      !/This visit is finished|Start one to record results/.test(await mainText(look)), (await mainText(look)).slice(0, 200))
    const answers = look.locator('main button[aria-pressed]')
    const n = await answers.count()
    log('…every answer there is disabled', n > 0 && (await answers.evaluateAll(els => els.every(el => el.disabled))), String(n))
    await look.close()

    // The client pages say so instead of offering a form.
    const newClient = await open(ctx, '#/new-client')
    log('New Client, reached by its address: the observer line, no form',
      await until(async () => /You're an observer/.test(await mainText(newClient))) && (await newClient.locator('main input').count()) === 0)
    await newClient.close()
    const edit = await open(ctx, '#/edit-client')
    log('Edit Client too', await until(async () => /You're an observer/.test(await mainText(edit))) && (await edit.locator('main input').count()) === 0)
    await edit.close()
    await ctx.close()
  }

  // ── The seat taken away while the page was open ──────────────────────────
  // The app still thought they could work; the database says otherwise.
  {
    const server = new FakeServer()
    server.seedClient()
    server.plan = { enforced: true, isPro: true, plan: 'pro', worker: true }
    const ctx = await newDevice(server)
    const page = await open(ctx)
    await goToSite(page)
    server.plan = { enforced: true, isPro: true, plan: 'pro', worker: false, hasSeat: false }
    await button(page, /^Start PM$/).click()
    log('a start refused for want of a seat says why, in words',
      await until(async () => /It saves once the owner gives you a seat/.test(await mainText(page))), (await mainText(page)).slice(0, 300))
    log('…never the upgrade sheet', (await page.getByRole('dialog').count()) === 0)
    log('…and nothing reached the database', server.visits.size === 0)
    await page.close()
    await ctx.close()
  }

  // ── A member with a seat sees none of it ─────────────────────────────────
  {
    const server = new FakeServer()
    server.seedClient()
    server.plan = { enforced: true, isPro: true, plan: 'pro', worker: true, hasSeat: true }
    const ctx = await newDevice(server)
    const page = await open(ctx)
    await sleep(300)
    log('no observer line', !/observer/i.test(await bodyText(page)))
    const labels = await navLabels(page)
    log('New Client and Edit Client are in the menu', labels.includes('New Client') && labels.includes('Edit Client'))
    await goToSite(page)
    log('Start is there', (await button(page, /^Start PM$/).count()) === 1)
    await page.close()
    await ctx.close()
  }

  // ── A database without 0020 says nothing about seats ─────────────────────
  {
    const server = new FakeServer()
    server.seedClient()
    server.plan = { enforced: false }
    const ctx = await newDevice(server)
    const page = await open(ctx)
    await goToSite(page)
    log('nothing said about seats: everything as before', (await button(page, /^Start PM$/).count()) === 1 && !/observer/i.test(await bodyText(page)))
    await page.close()
    await ctx.close()
  }

  // ── Equipment, on a check that lists items one by one ────────────────────
  // In test mode with the plan said to be an observer's, as tests/billing-app.mjs does.
  {
    const ctx = await testContext(browser, { viewport: { width: 1280, height: 900 } })
    const page = await ctx.newPage()
    page.on('pageerror', e => pageErrors.push(e.message))
    await page.goto(BASE, { waitUntil: 'networkidle' })
    const alarm = (id, label) => ({ id, assetType: 'smoke_alarm', roomId: null, label, make: '', model: '', serial: '',
      attributes: {}, installedOn: null, expiresOn: null, removedAt: null, createdAt: '2025-01-01T00:00:00.000Z' })
    await page.evaluate(seed => {
      localStorage.setItem('fc.clients', JSON.stringify(seed))
      localStorage.removeItem('fc.templates')
    }, [{ id: 'c1', name: 'Rental Co', locations: [{ id: 'l1', address: '10 Smith St', suburb: 'Toowong', city: 'Brisbane', state: 'QLD',
      postcode: '4066', floors: [{ id: 'f1', label: 'Upstairs', rooms: [{ id: 'h', name: 'Hallway', planNumber: '', roomType: 'hallway' }] }],
      assets: [alarm('a1', 'Hallway alarm')],
      visits: [{ id: 'v-done', kind: 'qld_smoke_alarm', startedAt: '2026-01-10T09:00:00.000Z', completedAt: '2026-01-10T15:00:00.000Z',
        rooms: {}, exports: [{ revision: 1, filename: 'Rev 1.pdf', createdAt: '2026-01-10T15:00:00.000Z' }], exportPreference: null }] }] }])
    await page.goto(BASE + '#/qld-smoke-alarm', { waitUntil: 'networkidle' })
    await page.reload({ waitUntil: 'networkidle' })
    const ENT = await page.evaluate(() =>
      performance.getEntriesByType('resource').map(r => r.name).filter(u => u.includes('/src/lib/entitlements.js')).pop() ?? '/src/lib/entitlements.js')
    const as = async worker => page.evaluate(async ({ url, worker }) => {
      const mod = await import(url)
      await mod.openEntitlements('team', 'user', { getEntitlements: async () => ({
        enforced: true, accountType: 'provider', plan: 'pro', isPro: true, visitLimit: null, visitsUsed: 0,
        packs: ['core', 'qld_electrical'], worker, hasSeat: worker }) })
    }, { url: ENT, worker })
    await as(false)
    await page.locator('tbody tr').filter({ hasText: 'Rental Co' }).click()
    await page.locator('tbody tr').filter({ hasText: '10 Smith St' }).click()
    const panel = page.getByRole('region', { name: 'Equipment' })
    log('an observer sees the site\'s equipment listed', await until(async () => /Hallway alarm/.test((await panel.textContent().catch(() => '')) ?? '')))
    log('…with no way to add an item', (await panel.getByRole('button', { name: /\+ Add/ }).count()) === 0)
    log('…or to open one to edit', (await panel.getByRole('button', { name: /^Edit / }).count()) === 0
      && (await panel.getByRole('button', { name: 'Hallway alarm' }).isDisabled()))
    log('a finished visit\'s report record is listed, with no Delete (that\'s a write)',
      /Revision 1/.test(await page.locator('main').textContent()) && (await page.getByRole('button', { name: 'Delete revision 1' }).count()) === 0)
    await as(true)
    log('given a seat, the same panel offers both again',
      await until(async () => (await panel.getByRole('button', { name: /\+ Add smoke alarm/ }).count()) === 1)
      && (await panel.getByRole('button', { name: 'Edit Hallway alarm' }).count()) === 1)
    log('…and the report record its Delete (no session here, so no role to ask)',
      (await page.getByRole('button', { name: 'Delete revision 1' }).count()) === 1)
    await page.close()
    await ctx.close()
  }

  // ── What the real api.js makes of the plan read ──────────────────────────
  {
    const ctx = await testContext(browser, { viewport: { width: 1280, height: 900 } })
    let answer = null
    await ctx.route('**/*', route => {
      const url = new URL(route.request().url())
      if (url.hostname === localhost) return route.continue()
      const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*', 'Access-Control-Allow-Methods': '*' }
      if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors })
      if (url.pathname === '/rest/v1/rpc/team_entitlements') {
        return route.fulfill({ status: 200, contentType: 'application/json', headers: cors, body: JSON.stringify(answer) })
      }
      return route.abort()
    })
    const page = await ctx.newPage()
    page.on('pageerror', e => pageErrors.push(e.message))
    await page.goto(BASE, { waitUntil: 'networkidle' })
    const configured = await page.evaluate(async () => (await import('/src/lib/supabase.js')).isSupabaseConfigured)
    const read = async body => {
      answer = body
      return page.evaluate(async () => (await import('/src/lib/api.js')).getEntitlements('team'))
    }
    if (!configured) {
      log('api.js: skipped, Supabase isn\'t configured for this dev server', true)
    } else {
      let e = await read({ enforced: true, is_pro: true, seats_used: 3, seats_held: 2, has_seat: false, worker: false, paused_until: '2026-12-01T00:00:00Z' })
      log('api.js: the observer\'s plan read says they can\'t work, and how many hold seats',
        e.worker === false && e.hasSeat === false && e.seatsHeld === 2 && e.seatsUsed === 3, JSON.stringify(e))
      log('api.js: …and when a pause ends Pro', e.pausedUntil === '2026-12-01T00:00:00Z')
      e = await read({ enforced: false, is_pro: false, seats_used: 2 })
      log('api.js: a database without 0020: a seat, able to work, everyone holding one, no pause',
        e.worker === true && e.hasSeat === true && e.seatsHeld === 2 && e.pausedUntil === null, JSON.stringify(e))
    }
    await page.close()
    await ctx.close()
  }

  log('no page errors', pageErrors.length === 0, pageErrors.join(' | '))
} finally {
  await browser.close()
}
