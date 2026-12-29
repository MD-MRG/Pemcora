/**
 * Step E6: a report shows the site as the visit was done at it (migration 0019).
 *
 * In Node, no dev server. The SQL suite proves the database keeps the site on
 * the visit; this holds the app to using it.
 *
 *   node tests/visit-site.mjs
 *
 * What it holds the app to:
 *   - siteAsVisited(): the visit's kept address over the site's current one,
 *     the rest of the site (its visits, rooms, id) untouched; the site as it
 *     is when the visit has no copy yet (local mode, or offline)
 *   - the app reads `site` from the database, and never writes it
 *   - every report the visit page makes (spreadsheet, PDF, sent) gets it
 */
import { readFileSync } from 'node:fs'

const log = (k, v, extra = '') => console.log(`${v ? 'PASS' : 'FAIL'}  ${k}${extra ? ' — ' + extra : ''}`)
const { siteAsVisited } = await import('../src/lib/visitSite.js')

const LOCATION = {
  id: 'loc1', address: '99 Brand New St', suburb: 'Fitzroy', city: 'Melbourne', state: 'VIC', postcode: '3065',
  floors: [{ id: 'f1' }], visits: [{ id: 'v0' }],
}
const KEPT = { address: '10 Old St', suburb: 'Richmond', city: '', state: 'VIC', postcode: '3121' }

let s = siteAsVisited(LOCATION, { id: 'v1', site: KEPT })
log('a report shows the address the visit was done at',
  s.address === '10 Old St' && s.suburb === 'Richmond' && s.city === '' && s.state === 'VIC' && s.postcode === '3121', JSON.stringify(s))
log('…keeping the rest of the site as it is (its id, floors and visits)',
  s.id === 'loc1' && s.floors === LOCATION.floors && s.visits === LOCATION.visits)
log('…without changing the site itself', LOCATION.address === '99 Brand New St')
log('a visit with no copy yet (local mode, offline): the site as it is',
  siteAsVisited(LOCATION, { id: 'v2' }) === LOCATION && siteAsVisited(LOCATION, { id: 'v3', site: null }) === LOCATION)
s = siteAsVisited(LOCATION, { site: { address: '10 Old St' } })
log('a copy missing a part takes that part from the site', s.address === '10 Old St' && s.suburb === 'Fitzroy')
log('no site, or no visit: nothing breaks', siteAsVisited(null, { site: KEPT }) === null && siteAsVisited(LOCATION, null) === LOCATION)

const API = readFileSync(new URL('../src/lib/api.js', import.meta.url), 'utf8')
const ADAPTER = readFileSync(new URL('../src/lib/adapters/supabase.js', import.meta.url), 'utf8')
const PAGE = readFileSync(new URL('../src/workflows/WorkflowPage.jsx', import.meta.url), 'utf8')
log('the app reads the visit\'s site from the database', /site: r\.site \?\? null/.test(API) && /site: v\.site \?\? null/.test(ADAPTER))
const writes = API.slice(API.indexOf('export async function startVisit'), API.indexOf('export async function updateVisit') + 1200)
log('…and never sends it (starting or saving a visit)', !/\bsite:/.test(writes) && !/row\.site\b/.test(writes))
const report = PAGE.slice(PAGE.indexOf('const report = {'), PAGE.indexOf('const report = {') + 300)
log('every report the visit page makes uses it', /location: siteAsVisited\(location, visit\)/.test(report), report.slice(0, 160))
