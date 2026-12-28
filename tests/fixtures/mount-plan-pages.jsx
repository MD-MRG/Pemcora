// Puts the upgrade sheet, the Teams page and Team Setup on the page with a signed-in
// person behind them, for tests/entitlements.mjs and tests/signup.mjs. They only do
// their real work with a session, and the suites run without one. Served by the dev
// server; nothing in src/ imports it, so it never reaches a build.
import { createRoot } from 'react-dom/client'
import { HashRouter } from 'react-router-dom'
import { AuthContext } from '../../src/context/auth.js'
import { TeamContext } from '../../src/context/team.js'
import { TeamProvider } from '../../src/context/TeamContext.jsx'
import { openEntitlements, upgradeConfirmation, visitSheet } from '../../src/lib/entitlements.js'

// What the banner above every page would say (PlanBanners isn't mounted with a card).
export const confirmation = () => upgradeConfirmation()
import StarterPackCard from '../../src/components/StarterPackCard.jsx'
import BillingCard from '../../src/components/BillingCard.jsx'
import PlanBanners from '../../src/components/PlanBanners.jsx'
import UpgradeSheet from '../../src/components/UpgradeSheet.jsx'
import Teams from '../../src/pages/Teams.jsx'
import TeamSetup from '../../src/screens/TeamSetup.jsx'

// What a new team called on the server, for the suite to read back. `answer` is what
// the next call gets: nothing, or { error: { message, code } }.
const created = (window.__created = [])
window.__answer = null

function mount(role, content, { hasTeam = true, others = [] } = {}) {
  const user = { id: 'user', email: 'sam@example.com' }
  const team = {
    id: 'team',
    name: 'Northpoint',
    description: '',
    inviteCode: 'x',
    role,
    memberCount: 3,
    adminCount: 2,
  }
  const host = document.createElement('div')
  document.body.replaceChildren(host)
  createRoot(host).render(
    <AuthContext.Provider value={{ session: { user }, user }}>
      <TeamContext.Provider
        value={{
          team: hasTeam ? team : null,
          teams: hasTeam ? [team, ...others] : [],
          role,
          isOwner: role === 'owner',
          isAdmin: role === 'owner' || role === 'admin',
          refresh: async () => {},
          createOrganisation: async details => {
            created.push(details)
            return window.__answer ?? {}
          },
          setActiveTeam: () => {},
        }}
      >
        {content}
      </TeamContext.Provider>
    </AuthContext.Provider>,
  )
}

// The plan the mounted pages see, from the same copy of entitlements.js they use
// (after a hot reload the page can hold more than one). `read` answers each time
// it's asked.
export const openPlan = read => openEntitlements('team', 'user', { getEntitlements: read })

export const mountSheet = (role, plan = null) =>
  mount(role, <UpgradeSheet sheet={visitSheet(plan, 'maintenance')} onClose={() => {}} />)

// `others`: more teams the person is in, as { id, name, role }.
export const mountTeams = (role, others = []) =>
  mount(
    role,
    <HashRouter>
      <Teams />
    </HashRouter>,
    { others },
  )

export const mountStarterCard = role => mount(role, <StarterPackCard />)

export const mountBillingCard = role => mount(role, <BillingCard />)

export const mountPlanBanners = role =>
  mount(
    role,
    <HashRouter>
      <PlanBanners />
    </HashRouter>,
  )

// The team the app opens on, chosen by the real TeamProvider from my_teams().
export function mountOpenTeam() {
  const user = { id: 'user', email: 'sam@example.com' }
  const host = document.createElement('div')
  document.body.replaceChildren(host)
  createRoot(host).render(
    <AuthContext.Provider value={{ session: { user }, user }}>
      <TeamProvider>
        <TeamContext.Consumer>
          {({ team }) => <p data-testid="open-team">{team?.name ?? ''}</p>}
        </TeamContext.Consumer>
      </TeamProvider>
    </AuthContext.Provider>,
  )
}

// With every choice open, or as the live site has them.
export const mountTeamSetup = ({ allOpen = false } = {}) =>
  mount(
    'owner',
    <TeamSetup opening={allOpen ? { pack: () => true, receiving: true } : undefined} />,
    { hasTeam: false },
  )
