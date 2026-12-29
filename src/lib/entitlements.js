// What a team has: its plan, its packs and how much of its allowance is used
// (build plan 2.3 to 2.6, and 2.11). Read from team_entitlements() when the app
// opens and after each visit starts. The last answer is kept per team, so a device
// with no signal still shows the right pages.
//
// This only explains the limits. The database enforces them, and can say no to
// something this thinks is fine, or yes to a second device joining an open visit
// with the allowance used up. So nothing here stops a request from being made.
//
// Not knowing means no restrictions. null is what the headless suites see, and a
// project without the function, and nothing is hidden from them.

import * as api from './api.js'
import { heldVisits, retryHeld } from './cache.js'
import { prefs } from './prefs.js'
import { isNetworkFailure } from './saveErrors.js'
import { PACKS, offeredPacks, packById, workflow } from '../data/packs/index.js'

// The allowance runs by the calendar month in Sydney, whatever the device's clock
// says about where it is (2.5).
const SYDNEY = 'Australia/Sydney'

const state = { teamId: null, userId: null, source: api, value: null, confirmation: null }
const listeners = new Set()

const emit = () => listeners.forEach(fn => fn())

export function subscribeEntitlements(fn) {
  listeners.add(fn)
  return () => listeners.delete(fn)
}

export const currentEntitlements = () => state.value

/** The team the app has just opened on. Answers at once with what this device last
 *  knew about it, and resolves when the database has had its say. */
export function openEntitlements(teamId, userId, source = api) {
  Object.assign(state, {
    teamId,
    userId,
    source,
    value: prefs.getLastEntitlements(userId, teamId),
    confirmation: null,
  })
  emit()
  return refreshEntitlements()
}

/** Asks again. Failing keeps what is known: this is never worth an error on screen. */
export async function refreshEntitlements() {
  const { teamId, userId, source } = state
  if (!teamId) return null
  try {
    const value = await source.getEntitlements(teamId)
    // Answering for a team this device has since switched away from.
    if (state.teamId !== teamId) return state.value
    state.value = value
    prefs.setLastEntitlements(userId, teamId, value)
    emit()
  } catch (e) {
    if (!isNetworkFailure(e)) console.error('[entitlements] could not read them', e)
  }
  return state.value
}

/** The team whose plan is open: the one the app is working in. Null with no team, as in local-only mode. */
export const entitledTeam = () => state.teamId

export function closeEntitlements() {
  Object.assign(state, { teamId: null, userId: null, source: api, value: null, confirmation: null })
  emit()
}

/* ── What the team may do ─────────────────────────────────────────────────── */

export const isProvider = e => !e || e.accountType === 'provider'

/**
 * May this person do field work in the team (E6f; 2.7)? An observer (no seat, or a
 * seat past the plan's number) reads only. Not knowing means yes, as everywhere
 * here: the database has the last word.
 */
export const canWork = e => !e || e.worker !== false

/** The line an observer sees above every page. */
export const OBSERVER_LINE =
  "You're an observer in this team: you can see its work, but not change it. Ask the owner for a seat."

export const holdsPack = (e, packId) => !e || packId === 'core' || e.packs.includes(packId)

/**
 * Does this team work under this pack: see its pages, give rooms its types? A pack
 * whose lists a licensed electrician hasn't checked yet (`proposed`) is never
 * assumed, even not knowing: only a team known to hold it sees it.
 */
export const usesPack = (e, packId) =>
  packById(packId)?.proposed ? !!e?.packs?.includes(packId) : holdsPack(e, packId)

/** The types this team's rooms can be given, from the packs it uses, none twice. */
export function roomTypesFor(e) {
  const types = new Map()
  for (const pack of PACKS) {
    if (!usesPack(e, pack.id)) continue
    for (const type of pack.roomTypes ?? []) if (!types.has(type.id)) types.set(type.id, type)
  }
  return [...types.values()]
}

/** The month's inspections, while the limits are on and this team has a limit. */
export function allowance(e) {
  if (!e?.enforced || e.visitLimit === null) return null
  return {
    limit: e.visitLimit,
    // Visits are counted with the limits off too, so this can start out past it.
    used: Math.min(e.visitsUsed, e.visitLimit),
    usedUp: e.visitsUsed >= e.visitLimit,
  }
}

/** The Custom List (the core pack's) is Pro's once the limits are on (E6g, M.D.'s note in 2.1). */
export const customNeedsPro = e => !!e?.enforced && !e?.isPro

/** Should the Start button say so? It still asks the database when pressed: a second
 *  device can join an open visit with the allowance used up (2.5). */
export function startNeedsUpgrade(e, kind) {
  const packId = workflow(kind).packId
  return (
    !!allowance(e)?.usedUp ||
    (!!e?.enforced && !holdsPack(e, packId)) ||
    (packId === 'core' && customNeedsPro(e))
  )
}

/** What the starter pack could be swapped for: nothing for a team without one, or
 *  once a visit has started under it (2.3). choose_starter_pack() has the last word. */
export function swapTargets(e) {
  if (!e?.starterPack || e.starterInUse) return []
  return offeredPacks().filter(pack => !e.packs.includes(pack.id))
}

export async function swapStarterPack(packId) {
  await state.source.chooseStarterPack(state.teamId, packId)
  await refreshEntitlements()
}

const NO_TEAM_YET = 'Inspections and reports'

/** The line under the name on the brand plate: what this team does. */
export function brandTagline(e) {
  if (!e) return NO_TEAM_YET
  if (!isProvider(e)) return 'Property compliance'
  const pack = packById(e.starterPack ?? e.packs.find(id => id !== 'core'))
  return pack?.tagline ?? NO_TEAM_YET
}

/* ── Dates ────────────────────────────────────────────────────────────────── */

/** "14 November" (month 'long') or "14 Nov" ('short'), the day it is in Sydney. */
export const dayLabel = (date, month, timeZone = SYDNEY) =>
  date.toLocaleDateString('en-AU', { day: 'numeric', month, timeZone })

// The 1st of next month, in Sydney. Built in UTC and read back in UTC, because it
// names a day on the calendar rather than a moment.
function nextReset(now) {
  const parts = new Intl.DateTimeFormat('en-AU', {
    timeZone: SYDNEY,
    year: 'numeric',
    month: 'numeric',
  }).formatToParts(now)
  const part = type => Number(parts.find(p => p.type === type).value)
  // `month` counts from 1, which makes it next month's index for Date.UTC.
  return new Date(Date.UTC(part('year'), part('month'), 1))
}

export const resetDay = (month, now = new Date()) => dayLabel(nextReset(now), month, 'UTC')

/** Said instead of the allowance when another Free team of the owner's has it (D11). */
export const FREE_ELSEWHERE_LINE =
  "No free inspection for this team: another Free team of its owner's does this kind of work and has it. Upgrade this team to Pro to start visits here."

/** "1 of 1 free inspection used this month · resets 1 Dec" */
export function usageLine(e, now = new Date()) {
  const left = allowance(e)
  if (!left) return null
  if (e.freeElsewhere) return FREE_ELSEWHERE_LINE
  const noun = left.limit === 1 ? 'inspection' : 'inspections'
  return `${left.used} of ${left.limit} free ${noun} used this month · resets ${resetDay('short', now)}`
}

/* ── Banners (2.6) ────────────────────────────────────────────────────────── */

/** What the app has to say about the plan, while it's still true. */
export function planBanners(e, now = new Date()) {
  if (!e) return []
  const ahead = iso => !!iso && new Date(iso) > now
  const banners = []
  if (!canWork(e)) banners.push({ kind: 'observer', title: OBSERVER_LINE })
  if (ahead(e.pastDueUntil)) {
    banners.push({
      kind: 'past-due',
      title: `The last payment for Pro didn't go through. Update the card by ${dayLabel(new Date(e.pastDueUntil), 'long')}, or this team moves to the Free plan.`,
    })
  }
  // A pause made in Stripe (E6c; M.D.'s note in 2.6): Pro until the end of the
  // period it was paused in.
  if (ahead(e.pausedUntil) && !(ahead(e.cancelAt) && new Date(e.cancelAt) <= new Date(e.pausedUntil))) {
    banners.push({
      kind: 'paused',
      title: `Billing for Pro is paused. Pro ends on ${dayLabel(new Date(e.pausedUntil), 'long')} unless it's resumed.`,
    })
  }
  if (ahead(e.cancelAt)) {
    banners.push({
      kind: 'cancelling',
      title: `Pro ends on ${dayLabel(new Date(e.cancelAt), 'long')}.`,
    })
  }
  return banners
}

/* ── The upgrade sheet (2.11) ─────────────────────────────────────────────── */

const PRO_ADDS = ['Unlimited inspections', 'Photos', 'Your logo on reports', 'Re-check reminders']

const KEPT = "Anything you've entered is kept and saves once you upgrade."

function allowanceSheet(e, now) {
  // One Free team per person per trade (D11): this one's owner has another.
  if (e?.freeElsewhere) {
    return {
      title: 'Another Free team has the free inspection',
      lines: [
        'Each person has one Free team for each kind of work, and another team of its owner\'s has this one\'s. On Pro, this team has unlimited inspections.',
      ],
      adds: PRO_ADDS,
      kept: KEPT,
      action: 'Upgrade to Pro',
      ask: 'to upgrade',
      intent: { kind: 'pro' },
    }
  }
  const limit = e?.visitLimit ?? null
  const what =
    limit === 1
      ? "this month's free inspection"
      : limit > 1
        ? `this month's ${limit} free inspections`
        : "this month's free inspections"
  return {
    title: `You've used ${what}`,
    lines: [`Your next free inspection comes on ${resetDay('long', now)}.`],
    adds: PRO_ADDS,
    kept: KEPT,
    action: 'Upgrade to Pro',
    ask: 'to upgrade',
    intent: { kind: 'pro' },
  }
}

/** A photo the plan refused. The item itself saved: only the photo didn't. */
export const photoSheet = () => ({
  title: 'Photos are part of Pro',
  lines: [
    'A photo of the label keeps its details with the item. The item itself is saved without it.',
  ],
  adds: PRO_ADDS,
  action: 'Upgrade to Pro',
  ask: 'to upgrade',
  intent: { kind: 'pro' },
})

/** Photos of a room on Free, once the limits are on: the same sheet, about the room. */
export const roomPhotoSheet = () => ({
  ...photoSheet(),
  lines: ['Photos keep what a room looks like with the site, and go in its reports. The room itself is saved without them.'],
})

function packSheet(e, packId) {
  const label = packById(packId)?.label ?? packId
  const canSwap = swapTargets(e).some(pack => pack.id === packId)
  return {
    swap: canSwap
      ? {
          packId,
          line: `This team hasn't started a visit under ${packById(e.starterPack)?.label}, so you can still swap it for this one.`,
          action: `Swap to ${label}`,
        }
      : null,
    title: `This team doesn't have the ${label} pack`,
    lines: [
      `New ${label} visits need the pack. Past visits, reports and due dates all stay as they are.`,
    ],
    adds: [],
    kept: "Anything you've entered is kept and saves once the pack is added.",
    action: `Add ${label}`,
    ask: 'to add it',
    intent: { kind: 'pack', packId },
  }
}

/** The Custom List on Free (E6g). */
export const customSheet = () => ({
  title: 'Custom lists come with Pro',
  lines: [
    'Make your own lists for any kind of job. Custom lists already done stay as they are, and one that’s open can still be finished.',
  ],
  adds: ['Custom lists', ...PRO_ADDS],
  kept: KEPT,
  action: 'Upgrade to Pro',
  ask: 'to upgrade',
  intent: { kind: 'pro' },
})

/** A visit the plan refused. The refusal's code says it was the plan, and what the
 *  team holds says which part of it. Never the message text. */
export function visitSheet(e, kind, now = new Date()) {
  const packId = workflow(kind).packId
  if (packId === 'core' && customNeedsPro(e)) return customSheet()
  return holdsPack(e, packId) ? allowanceSheet(e, now) : packSheet(e, packId)
}

/** A team with no seat left, when inviting someone or moving them in. `plan` is that
 *  team's own: it needn't be the one the app is working in, so its id goes too. */
export function seatSheet(teamName, plan, teamId = null) {
  const lines = [
    'Every seat on its plan is taken or already invited. Nobody can be added until there is one free.',
  ]
  const title = `${teamName ?? 'This team'} is full`
  return plan?.isPro
    ? {
        title,
        lines,
        adds: [],
        action: 'Add a seat',
        ask: 'to add seats',
        // One more than it has, charged at once (E6d). The person can join as an
        // observer meanwhile (2.7).
        intent: { kind: 'seats', teamId, seats: (plan.seatLimit ?? plan.seatsHeld ?? 0) + 1 },
      }
    : {
        title,
        lines,
        adds: ['More people in your team', ...PRO_ADDS],
        action: 'Upgrade to Pro',
        ask: 'to upgrade',
        intent: { kind: 'pro', teamId },
      }
}

/* ── Paying (E1d) ──────────────────────────────────────────────────────────── */

/** "$29": a price from Stripe, in cents, as the app shows it. No GST wording: Pemcora
 *  isn't registered for GST (D1), so the price is the whole price. */
export function priceText(cents) {
  if (!Number.isInteger(cents)) return null
  return `$${(cents / 100).toFixed(cents % 100 ? 2 : 0)}`
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

/**
 * Asks for the plan again until `ready` says it has what was paid for, or gives up.
 * Stripe tells the webhook within seconds, usually; the person can be back first.
 */
export async function waitForPlan(ready, { tries = 12, every = 1500 } = {}) {
  for (let i = 0; i < tries; i++) {
    const value = await refreshEntitlements()
    if (ready(value)) return value
    if (i < tries - 1) await sleep(every)
  }
  return state.value
}

const deps = { api, go: url => window.location.assign(url) }

/** Off to Stripe's Checkout, remembering which team it's for: it needn't be the one
 *  the app is working in (a team just made, or a full one someone is moving into). */
function toCheckout(teamId, url, use) {
  prefs.setPayingTeam(teamId)
  use.go(url)
}

const billingWord = loc => {
  const word = new URLSearchParams(loc.search).get('billing')
  return word === 'done' || word === 'cancelled' ? word : null
}

/**
 * The team the app opens on: the one this device was working in or, back from
 * Checkout, the one that was being paid for. Otherwise handleBillingReturn() would
 * wait for Pro on a team nobody paid for. Asking twice gives the same answer.
 */
export function teamToOpen(loc = window.location) {
  const paying = billingWord(loc) ? prefs.getPayingTeam() : null
  if (paying) prefs.setActiveTeam(paying)
  return paying ?? prefs.getActiveTeam()
}

/**
 * What "Upgrade to Pro", "Add seats" and "Add [pack]" do (2.11, E1d). `intent` says
 * which: { kind: 'pro' | 'pack' | 'seats' | 'manage', packId?, seats?, teamId? }.
 * The billing function decides what that means for the team (E1c):
 *   - Pro, or a pack: Stripe Checkout, which the browser goes to; or, for a team on a
 *     live subscription, the pack is added to it, and this waits for the plan to show it.
 *   - Seats, or managing: Stripe's customer portal. So is anything the function says
 *     belongs there (a team already on Pro).
 * Outcomes: 'redirect' (the browser is leaving for Stripe), 'added', 'not-yet' (billing
 * isn't set up), 'refused' with a message in words.
 *
 * Anything entered stays on the device while the browser is away: the save queue
 * keeps it there (B3), and afterUpgrade() saves what the plan had refused.
 */
export async function startUpgrade(intent = { kind: 'pro' }, use = deps) {
  const teamId = intent.teamId ?? state.teamId
  if (!teamId) return { outcome: 'not-yet' }
  const toPortal = async () => {
    const { url } = await use.api.openBillingPortal(teamId)
    use.go(url)
    return { outcome: 'redirect' }
  }
  try {
    if (intent.kind === 'manage') return await toPortal()
    // Seats change in Pemcora, charged at once (E6d; M.D.'s note in 2.7), not in
    // Stripe's portal.
    if (intent.kind === 'seats') {
      if (!Number.isInteger(intent.seats)) {
        return { outcome: 'refused', message: 'Choose the number of seats in Settings, under Plan and billing.' }
      }
      await use.api.changeSeats(teamId, intent.seats)
      if (teamId === state.teamId) {
        const fresh = await waitForPlan(value => value?.seatLimit === intent.seats)
        state.confirmation =
          fresh?.seatLimit === intent.seats
            ? `The team has ${intent.seats} ${intent.seats === 1 ? 'seat' : 'seats'} now.`
            : 'The seats are being changed. They show here as soon as Stripe confirms it.'
        emit()
      }
      return { outcome: 'added' }
    }
    const e = teamId === state.teamId ? state.value : null
    const packs = intent.kind === 'pack' ? [intent.packId] : []
    // Packs come with Pro (D2): a team not on Pro buys its seats with them.
    const ask =
      e?.isPro && packs.length
        ? { packs }
        : { seats: intent.seats ?? Math.max(e?.seatsUsed ?? 1, 1), packs }
    const res = await use.api.startCheckout(teamId, ask)
    if (res?.url) {
      toCheckout(teamId, res.url, use)
      return { outcome: 'redirect' }
    }
    if (res?.added) {
      const fresh = await waitForPlan(value => res.added.every(id => value?.packs?.includes(id)))
      await afterUpgrade()
      const labels = res.added.map(id => packById(id)?.label ?? id).join(', ')
      state.confirmation = res.added.every(id => fresh?.packs?.includes(id))
        ? `${labels} added.`
        : `${labels} is being added. It shows here as soon as Stripe confirms it.`
      emit()
      return { outcome: 'added' }
    }
    return { outcome: 'refused', message: 'That didn’t work. Try again in a moment.' }
  } catch (err) {
    if (err?.code === 'use_portal' || err?.code === 'already_subscribed') {
      try {
        return await toPortal()
      } catch (again) {
        return { outcome: 'refused', message: again.message }
      }
    }
    if (err?.code === 'not_set_up') return { outcome: 'not-yet' }
    return {
      outcome: 'refused',
      message: err?.message || 'That didn’t work. Try again in a moment.',
    }
  }
}

/**
 * Add-ons picked while making a team (2.3, E1d): they come with Pro (D2), so the new
 * team goes to Checkout for one seat and those packs. If billing isn't set up, or
 * says no, the team simply starts with its starter pack: the choice is kept in
 * teams.addons_wanted (B5) and Settings offers it again.
 */
export async function payForAddons(teamId, addons, use = deps) {
  if (!teamId || !addons?.length) return null
  try {
    const res = await use.api.startCheckout(teamId, { seats: 1, packs: addons })
    if (res?.url) {
      toCheckout(teamId, res.url, use)
      return 'redirect'
    }
  } catch {
    /* kept in addons_wanted, offered again in Settings */
  }
  return null
}

/**
 * A team made to be paid for (E6h): its owner already has a Free team of that kind
 * (D11), so it's made for Pro and goes straight to Checkout, one seat and any
 * add-ons picked. 'redirect', 'not-yet' (billing isn't set up), or 'refused' with
 * the words. Until it's paid, the team has no free inspection (0021).
 */
export async function payForPro(teamId, addons = [], use = deps) {
  if (!teamId) return { outcome: 'not-yet' }
  try {
    const res = await use.api.startCheckout(teamId, { seats: 1, packs: addons ?? [] })
    if (res?.url) {
      toCheckout(teamId, res.url, use)
      return { outcome: 'redirect' }
    }
    return { outcome: 'refused', message: 'That didn’t work. Try again from Settings, under Plan and billing.' }
  } catch (err) {
    if (err?.code === 'not_set_up') return { outcome: 'not-yet' }
    return { outcome: 'refused', message: err?.message || 'That didn’t work. Try again from Settings, under Plan and billing.' }
  }
}

/**
 * Coming back from Stripe (E1d): Checkout sends people back with `?billing=done` or
 * `?billing=cancelled`. Called once the team's plan is open, which is the team that was
 * being paid for (teamToOpen). Takes the word off the address so a reload doesn't do it
 * again.
 */
export async function handleBillingReturn(loc = window.location, history = window.history, wait = {}) {
  const word = billingWord(loc)
  if (!word) return null
  const params = new URLSearchParams(loc.search)
  params.delete('billing')
  const query = params.toString()
  history.replaceState(history.state, '', `${loc.pathname}${query ? `?${query}` : ''}${loc.hash}`)

  if (word === 'cancelled') {
    state.confirmation = 'Checkout was cancelled. Nothing was charged.'
    emit()
    return 'cancelled'
  }
  const fresh = await waitForPlan(value => !!value?.isPro, wait)
  if (fresh?.isPro) {
    await afterUpgrade()
  } else {
    state.confirmation =
      'Thanks. Your payment is being confirmed: Pro shows here as soon as Stripe tells us, usually within a minute.'
    emit()
  }
  return 'done'
}

export const upgradeConfirmation = () => state.confirmation

export function dismissUpgradeConfirmation() {
  state.confirmation = null
  emit()
}

/**
 * Back from paying: find out what the team has now, save what was waiting on it, and
 * say so. Only what the plan refused goes again. A visit refused over its date, say,
 * will be refused the same way and stays on the list until someone deals with it.
 */
export async function afterUpgrade() {
  const fresh = await refreshEntitlements()
  const waiting = Object.entries(heldVisits())
    .filter(([, record]) => record.reason === 'upgrade')
    .map(([id]) => id)

  let saved = 0
  for (const id of waiting) {
    const landed = await retryHeld(id)
    if (landed && !heldVisits()[id]) saved += 1
  }

  if (fresh?.isPro) {
    state.confirmation =
      saved > 1
        ? `You're on Pro. Your ${saved} visits are saved.`
        : saved === 1
          ? "You're on Pro. Your visit is saved."
          : "You're on Pro."
    emit()
  }
  return { saved, waiting: waiting.length }
}
