/**
 * What notify-admins says, for each kind of team notice (build plan E5b). No
 * Deno and no network, so tests/notify-admins.mjs runs it in Node.
 *
 * Every name and address in a notice was typed by somebody (the team's name, a
 * client, a site, an invitee), so each one is made a single short line, and
 * escaped before it reaches HTML. The helpers are deliver-report's, so there's
 * one copy of them.
 */
import { escapeHtml, longDate, oneLine } from '../deliver-report/message.js'

// The add-on packs' names, as src/data/packs has them. The function can't read
// src/, so they're here, and tests/notify-admins.mjs holds them to the registry.
export const PACK_LABELS = {
  av: 'AV maintenance and commissioning',
  vic_rental: 'Victorian rental safety checks',
  qld_electrical: 'Queensland electrical and smoke alarm compliance',
  electrical_general: 'Electrical compliance baseline',
}
export const packLabel = id => PACK_LABELS[id] ?? oneLine(id, 40)

/** INVITE_APP_URL, ending in a slash; null if it isn't an https (or local http) address. */
export function appBase(url) {
  const text = String(url ?? '').trim()
  if (!/^https:\/\/[^\s]+$/.test(text) && !/^http:\/\/localhost(:\d+)?(\/[^\s]*)?$/.test(text)) return null
  return text.endsWith('/') ? text : `${text}/`
}

/** The cron job's secret against the function's, without giving away how much matched. */
export function secretMatches(given, expected) {
  if (typeof given !== 'string' || typeof expected !== 'string' || expected.length < 32) return false
  const a = new TextEncoder().encode(given)
  const b = new TextEncoder().encode(expected)
  let diff = a.length ^ b.length
  for (let i = 0; i < b.length; i++) diff |= (a[i] ?? 0) ^ b[i]
  return diff === 0
}

// "Harbour Flats · 10 Smith St, Richmond (Smoke alarm safety check, started 3 November 2026)"
function visitLine(v) {
  const where = [oneLine(v?.address, 80), oneLine(v?.suburb, 40)].filter(Boolean).join(', ')
  const started = longDate(v?.started_at)
  const what = [oneLine(v?.workflow, 60), started && `started ${started}`].filter(Boolean).join(', ')
  return `${oneLine(v?.client, 60) || 'A client'}${where ? ` · ${where}` : ''}${what ? ` (${what})` : ''}`
}

/**
 * The email for one notice: { subject, text, html }. `openVisits` comes with a
 * 'pro_ending' notice, as the database has them when the email goes.
 */
export function noticeEmail({ kind, payload, teamName, openVisits = [], appUrl }) {
  const team = oneLine(teamName, 60) || 'your team'
  const p = payload ?? {}
  const app = appUrl ?? ''
  let subject, heading, lines, list = [], listIntro = '', after = [], button

  if (kind === 'pro_ending') {
    const ends = longDate(p.ends_at) || 'the end of the paid month'
    const visits = (openVisits ?? []).slice(0, 50).map(visitLine)
    subject = `Pemcora Pro for ${team} ends on ${ends}`
    heading = p.stage === 'day' ? `Pro ends tomorrow, ${ends}` : `Pro ends on ${ends}`
    lines = [`Pro for ${team} ends on ${ends}. After that the team is on the Free plan: one person and one inspection a month. Nothing is deleted.`]
    if (visits.length) {
      listIntro = 'Finish these open visits before then:'
      list = visits
    } else {
      lines.push('There are no open visits to finish.')
    }
    after = ['Changed your mind? Manage billing in Settings keeps Pro going.']
    button = { label: 'Open Settings', link: `${app}#/settings` }
  } else if (kind === 'payment_failed') {
    const until = longDate(p.until) || 'the deadline'
    subject = `${p.stage === 'day6' ? 'Last reminder: ' : ''}the payment for Pemcora Pro didn't go through`
    heading = p.stage === 'day6' ? 'Last reminder: update the card' : "The payment for Pro didn't go through"
    lines = [
      `The last payment for Pro for ${team} didn't go through. Update the card by ${until}, or the team moves to the Free plan.`,
      'In Pemcora, choose Update the card on the banner at the top of any page.',
    ]
    button = { label: 'Update the card', link: app }
  } else if (kind === 'packs_removed') {
    const named = (Array.isArray(p.packs) ? p.packs : []).slice(0, 20).map(packLabel).filter(Boolean)
    const names = named.length ? named : ['An add-on pack']
    const one = names.length === 1
    const why = p.reason === 'subscription_ended' ? 'Pro has ended' : 'its add-on was cancelled'
    subject = one ? `${names[0]} was removed from ${team}` : `Add-on packs were removed from ${team}`
    heading = one ? `${names[0]} was removed` : 'Add-on packs were removed'
    lines = [`${one ? `${names[0]} was` : 'These add-on packs were'} removed from ${team} because ${why}.`]
    if (!one) list = names
    after = [`Visits already done under ${one ? 'it' : 'them'} are kept. Add ${one ? 'it' : 'them'} again from Settings → Plan and billing.`]
    button = { label: 'Open Settings', link: `${app}#/settings` }
  } else if (kind === 'invite_cancelled_no_seats') {
    const email = oneLine(p.email, 120)
    const name = oneLine(p.name, 60)
    const who = name ? `${name}${email ? ` (${email})` : ''}` : email || 'someone'
    subject = `An invitation to ${team} was cancelled: all seats are taken`
    heading = 'An invitation was cancelled'
    lines = [`The invitation for ${who} was cancelled because all seats are taken.`]
    after = ['To invite them again, add a seat in Settings → Plan and billing, then invite them from the Teams page.']
    button = { label: 'Open Teams', link: `${app}#/teams` }
  } else if (kind === 'joined_as_observer') {
    // E6e: someone came in while every seat was taken (M.D.'s note in 2.7).
    const email = oneLine(p.email, 120)
    const name = oneLine(p.name, 60)
    const who = name ? `${name}${email ? ` (${email})` : ''}` : email || 'Someone'
    subject = `${who} joined ${team} as an observer`
    heading = 'Someone joined as an observer'
    lines = [
      `${who} joined ${team} as an observer because all seats are taken.`,
      'An observer sees the team’s work but can’t change anything.',
    ]
    after = ['To let them do field work, add a seat in Settings → Plan and billing, or give them one on the Teams page.']
    button = { label: 'Open Teams', link: `${app}#/teams` }
  } else if (kind === 'seats_reduced') {
    // E6e: the plan's seats dropped below the people holding them.
    const people = (Array.isArray(p.observers) ? p.observers : []).slice(0, 50).map(e => oneLine(e, 120)).filter(Boolean)
    const seats = Number.isInteger(p.seats) ? p.seats : null
    subject = `Fewer seats on ${team}: some members are observers now`
    heading = 'Some members are observers now'
    lines = [
      `${team} has ${seats === null ? 'fewer seats' : `${seats} ${seats === 1 ? 'seat' : 'seats'}`} now, fewer than the people holding them, so the most recently seated are observers until they’re given a seat again. Nobody was removed.`,
    ]
    if (people.length) {
      listIntro = 'Now observers:'
      list = people
    }
    after = ['Rearrange who holds the seats on the Teams page, or add seats in Settings → Plan and billing.']
    button = { label: 'Open Teams', link: `${app}#/teams` }
  } else if (kind === 'reminder_opt_out') {
    const what = oneLine(p.label, 80) || 'a check'
    const where = [oneLine(p.address, 80), oneLine(p.suburb, 40)].filter(Boolean).join(', ')
    const contact = oneLine(p.contact_name, 60) || oneLine(p.contact_email, 120) || 'The client'
    subject = `Re-check reminders turned off${where ? ` for ${where}` : ''}`
    heading = 'Re-check reminders turned off'
    lines = [`${contact} said re-check reminders for the ${what}${where ? ` at ${where}` : ''} are no longer needed, so they've stopped.`]
    after = ["It's still listed on Checks due. Nothing else has changed."]
    button = { label: 'Open Checks due', link: `${app}#/checks-due` }
  } else {
    subject = `A new notice for ${team} on Pemcora`
    heading = 'A new notice'
    lines = [`There's a new notice for ${team} in Pemcora.`]
    button = { label: 'Open Pemcora', link: app }
  }

  const footer = `You're getting this because you're an owner or admin of ${team} on Pemcora.`
  const h = escapeHtml
  const text = [
    ...lines,
    ...(list.length ? ['', ...(listIntro ? [listIntro] : []), ...list.map(l => `- ${l}`)] : []),
    ...(after.length ? ['', ...after] : []),
    '',
    `${button.label}: ${button.link}`,
    '',
    footer,
  ].join('\n')
  const html = `<!doctype html><html><body style="margin:0;background:#f4f6f8;padding:32px 16px;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#16283b">
  <div style="max-width:520px;margin:0 auto;background:#fff;border:1px solid #e3e8ee;border-radius:12px;padding:28px">
    <p style="margin:0 0 4px;font-size:13px;color:#5b7085">Pemcora · ${h(team)}</p>
    <h1 style="margin:0 0 16px;font-size:19px">${h(heading)}</h1>
    ${lines.map(l => `<p style="margin:0 0 14px;font-size:14px;line-height:1.55">${h(l)}</p>`).join('\n    ')}
    ${list.length ? `${listIntro ? `<p style="margin:0 0 8px;font-size:14px;font-weight:600">${h(listIntro)}</p>` : ''}<ul style="margin:0 0 16px;padding-left:20px;font-size:13.5px;line-height:1.6">${list.map(l => `<li>${h(l)}</li>`).join('')}</ul>` : ''}
    ${after.map(l => `<p style="margin:0 0 14px;font-size:13.5px;line-height:1.55">${h(l)}</p>`).join('\n    ')}
    <p style="margin:6px 0 24px"><a href="${h(button.link)}" style="display:inline-block;background:#1b3a5c;color:#fff;text-decoration:none;font-weight:600;font-size:14px;padding:12px 22px;border-radius:8px">${h(button.label)}</a></p>
    <p style="margin:0;font-size:12.5px;color:#5b7085;border-top:1px solid #e3e8ee;padding-top:16px">${h(footer)}</p>
  </div>
</body></html>`
  return { subject: oneLine(subject, 140), text, html }
}
