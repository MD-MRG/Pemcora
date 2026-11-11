/**
 * The site as a visit was done at it (build plan E6, migration 0019).
 *
 * The database copies a site's address onto each visit when it starts, and
 * keeps it: a visit follows edits to its site only until it's been finished
 * for 7 days or a report for it has gone out. Reports (the spreadsheet, the
 * PDF, a sent report) show that address, so renaming a site can't turn an old
 * visit into a report for somewhere else.
 *
 * A visit with no copy yet (local mode, or one started offline that hasn't
 * reached the database) uses the site as it is.
 */
const PARTS = ['address', 'suburb', 'city', 'state', 'postcode']

export function siteAsVisited(location, visit) {
  const kept = visit?.site
  if (!location || !kept || typeof kept !== 'object') return location
  const site = { ...location }
  for (const part of PARTS) site[part] = typeof kept[part] === 'string' ? kept[part] : (location[part] ?? '')
  return site
}
