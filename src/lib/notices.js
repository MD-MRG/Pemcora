/**
 * What a team notice says on the Teams page (build plan E5c). The same notices
 * are emailed to the team's owners and admins by notify-admins (E5b), which
 * words them at more length; this is the one line, and where to go about it.
 *
 * Notices are made by the database: an invitation cancelled for want of seats
 * (0006), a client turning off re-check reminders (0007), add-on packs removed
 * (0015), Pro ending and a payment that didn't go through (0016), someone
 * joining as an observer and seats reduced (0020).
 */
import { packById } from '../data/packs/index.js'
import { dayLabel } from './entitlements.js'

const text = (value, max = 120) =>
  String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max)

const day = iso => {
  const at = new Date(iso ?? '')
  return Number.isNaN(at.getTime()) ? '' : dayLabel(at, 'long')
}

/** "10 Nov": when the notice was made. */
export const noticeDate = iso => {
  const at = new Date(iso ?? '')
  return Number.isNaN(at.getTime()) ? '' : dayLabel(at, 'short')
}

const packName = id => packById(id)?.label ?? text(id, 40)

/** { title, link? { to, label } } for one notice. */
export function noticeText(notice) {
  const p = notice?.payload ?? {}
  switch (notice?.kind) {
    case 'pro_ending': {
      const ends = day(p.ends_at)
      return {
        title: `Pro ends${ends ? ` on ${ends}` : ' soon'}. Finish the open visits before then; after it the team is on the Free plan.`,
        link: { to: '/settings', label: 'Plan and billing' },
      }
    }
    case 'payment_failed': {
      const until = day(p.until)
      return {
        title: `A payment for Pro didn't go through.${until ? ` The card needs updating by ${until}, or the team moves to the Free plan.` : ''}`,
        link: { to: '/settings', label: 'Plan and billing' },
      }
    }
    case 'packs_removed': {
      const names = (Array.isArray(p.packs) ? p.packs : []).map(packName).filter(Boolean)
      const why = p.reason === 'subscription_ended' ? 'Pro ended' : 'its add-on was cancelled'
      const what = names.length ? names.join(', ') : 'An add-on pack'
      return {
        title: `${what} ${names.length > 1 ? 'were' : 'was'} removed because ${why}. Visits already done are kept.`,
        link: { to: '/settings', label: 'Plan and billing' },
      }
    }
    case 'invite_cancelled_no_seats': {
      const email = text(p.email)
      const name = text(p.name, 60)
      const who = name ? `${name}${email ? ` (${email})` : ''}` : email || 'someone'
      return { title: `The invitation for ${who} was cancelled because all seats are taken.` }
    }
    // Seats and observers (E6e; M.D.'s note in 2.7).
    case 'joined_as_observer': {
      const email = text(p.email)
      const name = text(p.name, 60)
      const who = name ? `${name}${email ? ` (${email})` : ''}` : email || 'Someone'
      return {
        title: `${who} joined as an observer because all seats are taken.`,
        link: { to: '/teams', label: 'Give them a seat' },
      }
    }
    case 'seats_reduced': {
      const people = (Array.isArray(p.observers) ? p.observers : []).map(e => text(e)).filter(Boolean)
      const seats = Number.isInteger(p.seats) ? p.seats : null
      const now = seats === null ? 'The team has fewer seats' : `The team has ${seats} ${seats === 1 ? 'seat' : 'seats'} now`
      return {
        title: `${now}, so ${people.length ? people.join(', ') : 'some members'} ${people.length === 1 ? 'is an observer' : 'are observers'} until given a seat again.`,
        link: { to: '/teams', label: 'Rearrange seats' },
      }
    }
    case 'reminder_opt_out': {
      const who = text(p.contact_name, 60) || text(p.contact_email) || 'The client'
      const where = [text(p.address, 80), text(p.suburb, 40)].filter(Boolean).join(', ')
      return {
        title: `${who} turned off re-check reminders for the ${text(p.label, 80) || 'check'}${where ? ` at ${where}` : ''}.`,
        link: { to: '/checks-due', label: 'Checks due' },
      }
    }
    default:
      return { title: 'A new notice for this team.' }
  }
}
