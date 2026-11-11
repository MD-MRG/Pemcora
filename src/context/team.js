import { createContext, useContext, useSyncExternalStore } from 'react'
import { canWork, currentEntitlements, roomTypesFor, subscribeEntitlements } from '../lib/entitlements.js'
import { useAuth } from './auth.js'

// Split from TeamProvider for the reason given in auth.js — a module that
// exports both a component and a hook loses Fast Refresh.
export const TeamContext = createContext(null)

export function useTeam() {
  const ctx = useContext(TeamContext)
  if (!ctx) throw new Error('useTeam must be used within TeamProvider')
  return ctx
}

/**
 * May this person delete a report record or reopen a finished visit?
 *
 * Owner and admin, per the role model. With NO session the answer is yes: that
 * is local-only mode — the headless suites, or a dev run without a backend —
 * where there is no team to be an admin of and the data belongs to this device
 * alone, so the restriction has nothing left to protect. Gating on it there
 * would only make the feature untestable.
 */
export function useCanManage() {
  const { session } = useAuth()
  const { isAdmin } = useTeam()
  return !session || isAdmin
}

/** The team's plan and packs, or null while they aren't known. See entitlements.js. */
export const useEntitlements = () => useSyncExternalStore(subscribeEntitlements, currentEntitlements)

/** May this person do field work here: hold a seat (E6f)? Yes when not known. */
export const useCanWork = () => canWork(useEntitlements())

/** The types this team's rooms can be given; none for a team whose packs have none. */
export const useRoomTypes = () => roomTypesFor(useEntitlements())
