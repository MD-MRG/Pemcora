# Pemcora editions — build plan for Claude Code

**What this is.** The complete plan for turning Pemcora from an AV-only maintenance app into
one app sold as editions: AV maintenance, rental electrical and smoke alarm compliance for
electricians, and a side for landlords and agencies who receive the reports. It brings
together everything decided in planning, M.D.'s notes on each part (marked **M.D.'s
note** below), and the full pack test lists.

**Status.** Nothing in this plan is built yet. The database drafts in `docs/editions/`
(`0006_editions.sql`, `0007_compliance_and_reports.sql`) pass their 72-check SQL suite but
have **not** been applied to Supabase, so Phase A changes them in place rather than adding
new migrations on top.

**Read with.** `docs/editions/data-model.md` describes the drafted data model. Where it and
this plan differ, this plan wins.

**Confirmed.** M.D.'s note on electrician packs ends mid-sentence ("Also add steps to
design…"). M.D. confirmed it meant smoke alarm checks for the other states, which the state
packs in step G2 include.

---

## 0. How to work through this plan

- Work phase by phase, in order. Each step says what to change and how to know it's done.
- Keep the repo's conventions:
  - migrations are safe to re-run and end with a verification query (see 0001–0005)
  - Row-Level Security and table privileges are two separate locks; use both
  - `SECURITY DEFINER` only where a rule needs it
  - test lists live in code (`src/data/`), never in SQL
  - Preventative Maintenance, Commissioning and every new workflow share one
    `src/workflows/WorkflowPage.jsx`, configured per workflow; never copy it
  - HashRouter, React 19, Vite, Tailwind v4, ExcelJS as today
- Today's AV app must keep working after every step.
- Never apply a migration to the live Supabase project, deploy an Edge Function or change
  Stripe without M.D.'s go-ahead.
- The plan limits stay switched off (`app_settings.enforce_limits = false`) until step E6.
- After each step, run `npm run lint`, the affected `tests/*.mjs` suites and, when SQL
  changed, `docs/editions/test/run_tests.py`. Add tests for anything new.
- One commit per step, one pull request per phase.

### 0.1 Effort level for each phase

Claude Code starts Opus 5.5 at `medium` effort, and a top-level `effortLevel` in the user
settings file doesn't apply to Opus 5.5. Before each phase, run `/effort` and pick the level
below. Pressing Enter in the picker saves it as the Opus 5.5 default; pressing `s` applies
it to that session only. `max` applies to the current session only.

Higher levels test more edge cases and check more of their own work, but they're slower and
use more tokens. `max` can overthink, so keep it for review passes.

| Step | Effort | Why |
|---|---|---|
| A1–A3b database drafts and their tests | `xhigh` | security rules, races and billing state; mistakes are hard to undo once applied |
| Before A4 and before E6 | `max`, in a fresh session | a separate review that looks only for security holes, before the migrations go live and before the limits are switched on |
| B1 pack files, B5 sign-up | `medium` | clear scope: moving lists and building one screen |
| B2 template schema, B4 entitlements | `high` | existing AV data and every error path must keep working |
| B3 offline and multiple devices | `xhigh` | the hardest app change; a mistake here loses field data |
| C1 workflow page | `high` | shared by every workflow, including today's AV visits |
| C2–C4 equipment, settings, Due page | `medium` | screens on top of finished database functions |
| C5 signed-in devices | `xhigh` | it ends logins: a mistake signs someone else out, or leaves a lost device signed in |
| D1 PDF builder | `medium` | mostly layout |
| D2–D3 sending, report links and saving | `xhigh` | public links, short-lived file links and the email check protect landlords' data |
| D4 landlord side | `medium` | screens on top of finished functions |
| E1–E5 billing | `xhigh` | money, and webhooks that can arrive late, twice or out of order |
| E6c–E6h, the review's fixes | `xhigh` | seats, observers and every write policy on field data |
| E6i, after those fixes | `max`, in a fresh session | a re-check of only what E6c–E6h changed, before the limits are switched on |
| F reminders | `high` | one email per cycle, working opt-out links, no duplicates |
| G state packs | `high` | the research must be accurate; a licensed electrician still checks every list |
| H tests and docs | `high` for `tests/rls.mjs`, `medium` for docs | |

---

## 1. Context and priorities

- **Who it's for.** Providers do inspections: AV integrators and electricians. Landlords
  and agencies receive reports and track what each property owes.
- **Why now.** From 13 October 2026, every Victorian rental needs an electrical and gas
  safety check every 2 years, and since 25 November 2025 a smoke alarm check every 12
  months. Every Queensland home must meet the new smoke alarm rules by 1 January 2027.
- **Growth loop.** Every report an electrician sends brings a landlord into Pemcora, so
  sending reports stays free on every plan.
- **Optional fast track.** The Queensland smoke alarm pack needs the fewest new app
  features. Building it first is a bonus for the 1 January 2027 deadline, not a
  requirement.
- **Stack today.** React app on GitHub Pages, Supabase (Postgres, Auth, Storage, Edge
  Functions), Resend for email (`supabase/functions/send-invite`). Stripe is new.

### Decisions already made

| Decision | Detail |
|---|---|
| One app, sold as editions | Packs per trade and state, not separate apps |
| Free plan | 1 seat, 1 inspection a month, the starter pack, no photos, no Custom List (M.D., 11 November), one Free team per person per trade (D11) |
| Pro plan | paid seats, observers, unlimited inspections, add-on packs, Custom List, photos, logo on reports, re-check reminders |
| Seats and observers | a member holds a seat (does field work) or is an observer (reads only); seats change in Pemcora, not Stripe's portal (M.D.'s note in 2.7) |
| Sending reports | free on both plans |
| Where limits live | in the database, because the app's key is public; the app only explains them |
| Limits at launch | shipped switched off; they count but refuse nothing until billing is live |
| Existing teams | Pro free of charge with the AV pack, permanently ("comped") |
| Card declined | 7 days to pay, then the team moves to Free (M.D.'s note) |
| Cancelling | Pro until the end of the paid period (M.D.'s note) |
| Report links | public view for 90 days; saving to an account never expires |

---

## 2. Product rules

This section is the specification. Phase A to H implement it.

### 2.1 Packs and workflows

Every visit belongs to one workflow (that's what `visits.kind` is), and every workflow
belongs to one pack. When someone starts a visit, the database checks the team holds the
pack that workflow belongs to.

Packs decide which kinds of inspection a team can do. The plan, Free or Pro, decides how
much: seats, inspections a month and photos. Adding another state later means adding its
pack and workflows to the catalogue and its test lists to the app, with no changes to the
database tables.

| Pack | Workflows | Repeats every | Who gets it |
|---|---|---|---|
| `core` | `custom` | — | every team; starting a Custom List needs Pro (M.D., 11 November) |
| `av` | `maintenance`, `commissioning` | set by the team or per client (2.8) | AV integrators |
| `vic_rental` | `vic_electrical_safety`, `vic_smoke_alarm` | 24 and 12 months, fixed by law | electricians in Victoria |
| `qld_electrical` (renamed from `qld_smoke`) | `qld_smoke_alarm`, `qld_electrical_safety` (new) | 12 months fixed; 24 months default, adjustable | electricians in Queensland |
| `electrical_general` (new) | `electrical_safety`, `smoke_alarm_check` | 24 and 12 months default, adjustable | electricians in states without their own pack yet |
| one per remaining state (G2) | to design | to research | electricians in that state |

- A workflow whose interval is set by law is marked `interval_fixed`; teams can't change it.
- Every electrician pack has the same shape as `vic_rental`: an electrical safety check and
  a smoke alarm check, with state rules where they exist (M.D.'s note).

### 2.2 Visits continue across days and dropped connections

> **M.D.'s note:** when a visit is not finished in one day or the internet connection
> drops, the visit needs to be able to continue afterwards and the data entered needs to
> remain. Same as in Pemcora.

- An open visit stays open until it's completed, on any day and any device, as in Pemcora
  today.
- A visit is counted once, when it's first saved to the database. Continuing, editing or
  finishing it later is never counted or refused, even after the allowance is used up or
  the plan changes.
- Reopening a finished visit is for corrections: completing it again keeps the date it was
  first completed, so its report and due dates stay as they were. A new inspection of the
  same site is a new visit, and counts. (Decided after the Phase A security review.)
- Anything entered survives a dropped connection, a closed app or a reload. Unsaved
  changes are kept on the device and sent when the connection returns.
- A visit started offline is checked when the device reconnects. If it's refused, it stays
  on the device marked "Not saved" and saves once the team upgrades. It never stops other
  changes from saving.

### 2.3 Getting and switching packs

| How | Who sets it | Example |
|---|---|---|
| `core` | every team, automatically | custom lists (starting one needs Pro) |
| Starter pack, one per team | owner or admin, at sign-up | an electrician in Victoria gets `vic_rental` |
| Add-on | the billing webhook, once paid | an AV firm adds `vic_rental` |
| Granted free (`comped`) | M.D., in the SQL editor | the existing team's `av` |

**Sign-up.** The sign-up screen asks what the team does and which state it's in, then picks
the matching starter pack:

| Team does | State | Starter pack |
|---|---|---|
| AV integration | any | `av` |
| Electrical work | Victoria | `vic_rental` |
| Electrical work | Queensland | `qld_electrical` |
| Electrical work | any other | `electrical_general`, until that state's pack exists |
| Landlord or property management | any | no pack (they receive reports) |

> **M.D.'s note:** when the matching pack is allocated, the team confirms the selection.
> The option to add another pack as an add-on is shown at the same time, with a "no
> add-on" option and a message saying add-ons can be added any time.

So after the questions, one confirmation screen shows:

- the matched starter pack, with a way to change it if the match is wrong
- the other packs as optional add-ons, with prices
- a "No add-on" choice, selected by default
- the line "You can add packs any time."

Choosing an add-on goes to checkout (add-ons come with Pro; decision D2).

**Switching.**

- The starter pack can be swapped until the team has started any visit under it. After
  that it's fixed, and getting another kind of inspection means adding a pack; otherwise a
  free account could switch packs every month and use them all for free.
- When a state's own pack is released, give it free to that state's teams on
  `electrical_general`.
- Losing an add-on only stops new visits of that kind. Past visits, sent reports and due
  dates all stay, and the app keeps them viewable even though it hides that pack's pages.
- A team's type (provider, landlord or agency) is fixed when it's created. Someone who does
  both, such as an electrician who owns rentals, has one team of each kind.

> **M.D.'s note (11 November, decision D11): one Free team per person per trade.** The
> trades are AV (`av`) and electrical (`vic_rental`, `qld_electrical`, `electrical_general`
> and each state pack to come). A person can own one Free AV team and one Free electrical
> team. A team that drops to Free while its owner already owns a Free team in that trade
> gets no free inspection.

- Making a second Free team in a trade the person already owns one in is refused, with an
  offer to upgrade. That covers a new team and a starter swap that changes trade.
- A team that drops to Free (cancelled, or a declined card past its 7 days) while its owner
  already owns a Free team in that trade gets no free inspection: it stays readable and its
  open visits can be finished, but it starts nothing new until it upgrades. The team that
  was Free first keeps its inspection.
- Confirmed with M.D. (11 November, D14 and D15): the same for a Free team handed over to someone
  who already owns a Free team in that trade; landlord and agency accounts aren't counted,
  since they hold no pack and no inspections.
- Each free inspection is counted on the team's owner as well as on the team, per trade per
  month (E6j, after the E6i re-check). So deleting a Free team and making a new one, or handing a
  team whose inspection was used to someone else, doesn't bring another free inspection that
  month.
- One person with several email addresses counts as several people (section 6).
- A new inspecting team never silently gets AV. The new sign-up always passes a pack; only
  today's `create_team()` keeps the AV fallback, until the new sign-up replaces it.

### 2.4 Plans

| | Free | Pro | Enforced by |
|---|---|---|---|
| Seats (people doing field work) | 1 | the seats paid for, or unlimited | the database, when someone joins, accepts an invite or is moved in, when an invite is sent, and on every write to field data (2.7) |
| Observers (read only) | none can be added; members left over from Pro stay as observers | any number | the database (2.7) |
| Inspections a month | 1 (none for a second Free team in a trade, D11) | unlimited | the database, when a visit is saved for the first time |
| Packs | the starter pack | starter plus paid add-ons | the database, when a visit is started |
| Custom List | no new ones | yes | the database, when a visit is started |
| Photo evidence | no | yes | the database, on upload and on the photo record |
| Your logo on reports | no | yes | the app, until reports are made on the server |
| Re-check reminder emails | no | yes | the daily reminder job |
| Sending reports to landlords | yes | yes | not limited |

A team counts as Pro when its plan is Pro and its status is active, trialing, or past due
for less than 7 days, and it isn't paused past the end of the period it was paused in
(2.6). A cancelled team, or one with no plan record, is treated as Free.

### 2.5 Monthly inspection allowance

- Each team has a counter per calendar month, Sydney time. It resets at midnight on the
  1st.
- A visit counts once, when it's first saved to the database. A refused attempt uses
  nothing. Deleting a visit doesn't give the inspection back.
- Counting uses the server's clock, not the start date the device sends (see 2.12).
- Each team's Free allowance is stored on its plan record, so one team can be given more
  (say 5 as a launch offer) or unlimited.

> **M.D.'s note:** if one device starts a visit, another device can start the same visit,
> but the other device can't start a different visit once the allowance is reached.

- Same site, same check, already open: the second device joins the open visit and nothing
  more is counted, even when the allowance is used up.
- Anything else once the allowance is used up: refused.
- Verified on a local copy of the drafts: as written, the draft refuses the second device
  instead of letting it join. Step A1 fixes this.

Open decision D3: a Victorian electrical check and smoke alarm check at the same house on
the same day currently count as 2 inspections.

### 2.6 Billing lifecycle

- **Trial.** Counts as Pro.

> **M.D.'s note:** when a card is declined, payment needs to be made within 7 days; if not,
> the plan moves to Free.

- **Card declined.** The team stays Pro for 7 days from the first failed payment. The app
  shows a banner with the deadline and a link to update the card, and admins get emails on
  days 0, 3 and 6. After 7 days the database treats the team as Free, even if Stripe
  hasn't caught up yet. A successful payment ends it.

> **M.D.'s note:** when the subscription is cancelled, all started visits need to be
> finished before the start of the new billing cycle.

- **Cancelling.** Cancellation always takes effect at the end of the paid period. Until
  then the team stays Pro, and the app shows "Pro ends on 15 November. Finish these open
  visits before then:" with the list of open visits. Admins get emails 7 days and 1 day
  before. After the period ends, Free limits apply to new actions; visits still open stay
  editable so no work is lost (decision D4).
- **Downgrading deletes nothing.** Extra members stay, as observers (2.7), and nobody new
  can join. Old photos stay, but new ones are refused. The team drops back to 1 inspection
  a month. The database won't remove paid add-on packs when they're cancelled, so the
  billing webhook does it (step E2, M.D.'s note). Add-on packs follow Pro: a team the
  database treats as Free (a declined card past its 7 days) loses them at the next billing
  event, as on a cancellation (E6c).

> **M.D.'s note (11 November): additions are charged at once.** A team has one billing
> date, the day its subscription started. A seat or pack added later is charged straight
> away for the rest of that month, pro rata, then renews with everything else on the
> team's date. Example: Pro with 1 seat on 2 March costs A$29 on 2 March; a second seat on
> 8 March costs about A$23.39 on 8 March (25 of the 31 days to 2 April); on 2 April and
> each 2nd after, both seats are A$58 together. Each seat can't have its own date: in
> Stripe that would mean a subscription per seat, so several charges a month for one team.

- **Adding a seat or a pack** charges the card at once. A declined card means no seat and no
  pack. Nothing can be added while a payment is overdue, or while the team isn't Pro.
  (This replaces E1c's "charged on the next invoice", `stripe.md` question 3.)
- **Removing a seat** is credited for the rest of the month on the next invoice (Stripe's
  default). The owner first picks who loses a seat (2.7).

> **M.D.'s note (11 November): paused billing.** A subscription paused in Stripe shows as
> Paused in Pemcora. It stays Pro until the end of the billing period it was paused in,
> then is Free. Resuming makes it active again.

- **Paused.** Pemcora's portal doesn't offer pausing; this covers a pause made in Stripe's
  dashboard (`pause_collection`, or Stripe's own `paused` status). Stripe keeps rolling
  periods over while paused, so the end date is kept from the first paused event and never
  moves later, as `past_due_since` is. The app shows a Paused banner with the date.

### 2.7 Seats and invitations

- Invitations that haven't been accepted count as taken seats, so a full team can't send
  more. The admin sees "team is full" when trying to invite.

> **M.D.'s note:** if two people go for the last seat at the same moment, only one gets it,
> and the admin gets a message like "invite was cancelled, all seats are taken". The
> message needs to include the name of the person who was invited but didn't get the seat.

- This can happen when the seat count is lowered after invitations went out, or when
  someone joins with the team code while an invitation is still open.
- The person who misses out sees "This team is full. Ask the person who invited you."
- Their invitation is cancelled, and every owner and admin gets a notice in the app and by
  email: "The invitation for Jane Smith (jane@example.com) was cancelled because all seats
  are taken."
- Invitations gain an optional name field so the notice can name the person. Without it,
  the notice uses the email address.
- **Changed for Pro by the observers note below (11 November):** on Pro the person who
  misses out joins as an observer instead. The three bullets above still hold on Free.

> **M.D.'s note (11 November): seats and observers.** Each member either holds a seat or is
> an observer. The role (owner, admin, member) decides who manages the team: invites,
> seats, billing. The seat decides who does field work. An owner or admin without a seat
> still manages the team. Observers are read-only: they see clients, sites, visits in
> progress, sent reports and how many were done, but can't create or edit anything, and
> can't export Excel or PDF reports or send them. When the paid seats go down, the owner
> picks who becomes an observer; nobody's account is removed, and only the owner removes
> people. The owner can add people as observers and give them a seat once one is bought.
> Adding observers is Pro only: a Free team can't add any. Members left over when a team
> drops to Free stay, as observers.
>
> On Pro, an invitation or join code used when every seat is taken brings the person in as
> an observer, and the owners and admins get a notice: "Jane Smith (jane@example.com)
> joined as an observer because all seats are taken". The person sees that they're an
> observer until a seat is given to them. On Free it's refused, as above.

- **Seats change in Pemcora, not in Stripe's portal.** The portal's "Update quantities" is
  turned off. Adding seats is charged at once (2.6). Lowering them goes to Stripe only after
  the owner has picked who loses a seat, and never below the people holding seats.
- **If Stripe's seats drop below the people holding them some other way** (a change in
  Stripe's dashboard, or Pro ending, which leaves Free's 1 seat), an owner holding a seat
  keeps it and the most recently seated others become observers, at once. The owners and admins get a
  notice to rearrange.
- **Inviting.** An invitation says whether it's for a seat or as an observer. Seat
  invitations still count against seats (above); observer invitations are Pro only.
- **The database enforces it.** Every write to field data and every report action (send,
  resend, withdraw, recording an export) needs a seat. Reading needs only membership. Team
  management stays with the role.
- **Exports** are made in the browser from data an observer can read, so "no export" for
  observers is kept by the app; the database refuses recording one and refuses sending
  (section 6).
- Confirmed with M.D. (11 November, D13 and D16): a Free team's one seat is the owner's, and the
  owner can give it to another member; there's no cap on observers on Pro, since they're
  read-only.

### 2.8 Due dates, regular PM visits and reminders

**Due dates move on by themselves.**

- The first time a recurring check is completed at a site, the database adds it to that
  site's list. Each later completion moves the due date on from the day the work was done.
- Dates never move backwards: finishing an older visit late can't pull a newer due date
  back. Dates are Sydney dates.
- Each side keeps its own copy. The electrician's copy is their re-check list. The
  landlord's copy is their compliance tracker, and it moves on whenever a report is filed
  under that property, whichever electrician sent it.

**Regular PM visits for AV.**

> **M.D.'s note:** add an option to set a regular PM visit time frame for each client, and
> another to set a default time frame for all clients in the AV pack. If the default is
> set, setting a time frame for an individual client overrides it for that client only.

- AV settings get "Regular PM visit: every N months" as the team default for all clients.
- Each client gets "PM visits every N months" or "Use team default". A client's setting
  overrides the default for that client only.
- The interval applies to all of that client's sites. Changing it recalculates their due
  dates from the last PM visit.
- A site with no PM visit yet shows as "Not done yet" until the first one (decision D7).
- The same settings work for any workflow whose interval isn't fixed by law, such as
  `electrical_general`.

**Hand-entered checks.** When a landlord records a check by hand, such as a gas check, the
database works out the next due date, just as it does for visits and delivered reports.

**Expiring alarms.** The Due page and reminder emails also list smoke alarms expiring in the
next 3 months (adjustable), not just checks coming due.

**Reminders.**

> **M.D.'s note:** write a plan for reminders and add an option to turn them off.

- Once a day, a scheduled job finds checks coming due within each item's reminder window
  (30 days by default) for teams on Pro.
- It emails the client's contact a "Book your re-check" message with the electrician's
  contact details, listing what's due at that site and any alarms expiring there.
- It records when each reminder went out, so a client gets one per cycle. Completing the
  next visit resets it for the following cycle.
- Reminders can be turned off for the whole team (Settings), for one client (client page)
  and for one check (Due page). All default to on.
- Every email has a "No longer needed" link. Clicking it stops reminders for that check and
  tells the electrician, for example "Jane says the check at 10 Smith St is no longer
  needed." This covers a landlord who switches electricians.
- Once a client has switched reminders off with that link, the team can't switch them back
  on: an unsubscribe has to stick (Spam Act 2003). (Decided after the Phase A security
  review.)

### 2.9 Equipment register

- `assets` holds one row per physical item at a site: smoke alarms, RCDs, switchboards, and
  for AV displays or codecs. Items belong to the site, so they carry over between visits.
- Type-specific details live in `attributes`, defined by the pack. A replaced item is
  marked removed, not deleted.

> **M.D.'s note (yes, put it in the plan):** link test results to individual items.

- A template section can repeat for every item of one type at the site, such as each RCD
  or each smoke alarm, and each item's results are saved under that item. This needs
  template and app changes only, not new tables. The stored shape is in step A2.

### 2.10 Reports

**Sending.** The electrician taps Send on a finished visit. The app makes the PDF in the
browser and uploads it to the team's private report folder, where it can't be replaced or
deleted. A server function records the delivery and emails the landlord a private link. The
database fills in the site address and the electrician's business name itself, so neither
can be faked. Free accounts can send reports.

**The frozen copy.** A sent report is a record in `report_deliveries` plus the PDF. Once
sent, nobody can edit the record, and the PDF can't be replaced or deleted. Editing or
deleting the visit later changes neither. Only bookkeeping changes afterwards: when it was
first opened, who saved it and which property it's filed under.

- Filled in by the database: which check, the completion date, the declared outcome, the
  site address, the business name and company details, the technician's sign-off, who sent
  it, when, and the recipient's email.
- Written by the app (the snapshot): the client, the technician, visit start and completion
  dates; each room with its floor, the test list as used, every result and only the
  sections switched on; notes on failed tests and comments; whole-site results; readings
  with units; the equipment list as it stood that day; and a revision number when it
  corrects an earlier report.
- The PDF: the readable version of the same content, with the electrician's logo on Pro.

> **M.D.'s note (yes, put it in the plan):** photos and licence numbers.

- **Photos** are embedded in the PDF, resized. Landlords can't open the electrician's
  private photo folder, so the PDF is the only way photos reach them.
- **Licence numbers.** The business's licence and REC numbers go in the company details,
  and each technician's licence number in their own settings. Both print on reports.
  Consumer Affairs Victoria requires the electrician's name and licence or registration
  number on the electrical safety check record.
- **Sign-off.** The technician's name, licence number and signature are captured at
  sign-off and stored with the visit, so later changes to settings don't rewrite it. The
  database adds who was signed in and when it was saved.

**Reading, saving and filing.**

- Only the address a report was sent to can save it, by signing up or signing in with that
  email.
- Pemcora looks for a property in that account with the same street address and suburb.
  If one matches, the report is filed there and the property's due date moves on.
  Otherwise it arrives unfiled, and the landlord picks the property or creates it from the
  report's address.
- Filing links the electrician's site to the landlord's property, so the next report for
  that site files itself when it goes to anyone in that landlord's account. The landlord
  can remove the link.
- A report sent to the wrong address can be withdrawn until it's saved. A report that files
  itself counts as saved straight away, so a mistake there is fixed by sending a corrected
  report.

> **M.D.'s note (yes, put it in the plan):** report link expiry.

- Viewing without an account works for 90 days. After that, the link says it has expired
  and names the electrician to ask for a new one.
- Once the landlord saves the report, the link asks them to sign in. They can still
  download the PDF to pass on, for example to a renter.
- Saving never expires, because it needs a sign-in with the right email.
- The report itself never expires; only the public view through the link does.
- The electrician gets a "Send again" button, which sends a fresh link and switches off the
  old one.
- The PDF is only ever served through links that last a few minutes.

### 2.11 When a limit refuses something

- **Show the allowance before it runs out.** Visit pages show "1 of 1 free inspection used
  this month · resets 1 Nov". Once it's used, the Start button becomes "Upgrade to start",
  so most refusals never reach the database.
- **Refusals get an upgrade sheet, not an error.** The sheet says plainly what happened,
  when the free inspection comes back, and what Pro adds (unlimited inspections, photos,
  your logo, re-check reminders). It has "Upgrade to Pro" and "Not now" buttons and the
  line "Anything you've entered is kept and saves once you upgrade."
- **Recognise refusals by their code.** HTTP 402 with the hint `upgrade` gets the sheet.
  Anything else gets the usual "Save failed" message. Never parse message text.
- Only owners and admins see "Upgrade to Pro". Others see who to ask.
- After payment, refresh the entitlements, save anything waiting, and confirm with "You're
  on Pro. Your visit is saved."
- A missing pack should rarely come up, because pages for packs a team doesn't hold are
  hidden. If it does, the sheet names the pack and offers to add it, or to swap the starter
  pack if the team hasn't used it yet.
- The same sheet, with different wording, covers a full team when inviting someone and
  photos on Free.

### 2.12 The backdating loophole

> **M.D.'s note:** explain further if and how a user could actually do it.

**How it could be done.** Pemcora's database key is built into the app, and each signed-in
user's login token is stored in their browser. Someone with programming skills could use
the browser's developer tools, or a short script with the Supabase library, to sign in as
themselves and create a visit directly in the database with a start date in last month. The
draft counts a visit only if its start date falls in the current month, which is how old
work imported from before an account existed is left out. So that visit wouldn't be
counted, and repeating it gives unlimited free inspections. The same trick could put false
completion dates on compliance reports, which matters more for a compliance product than
the lost revenue.

**What it takes and what it can't do.** It needs deliberate effort and technical knowledge;
the app itself never does it. It only affects the person's own team, because Row-Level
Security still blocks every other team. It can't get around packs, seats, photos or the
plan, which the database checks regardless of dates.

**The fix (step A1).**

- Count by the server's clock at the moment the visit is saved, so the start date no
  longer affects counting.
- Refuse start and completion dates more than 7 days in the past (long enough for a device
  that was offline) or in the future.
- Allow old work to be imported only through a one-time import window: owner-only, once per
  team, 15 minutes long. Work completed in the last 7 days still counts inside the window,
  whatever start date it claims. (Decided after the Phase A security re-check.)

---

## 3. Pack test lists

`core` and `av` are the lists in the app today (`src/data/testLists.js`). The others are
proposals built from the official forms and rules. A licensed electrician must check each
one before it ships.

Unless noted, every test records PASS, FAIL or N/A. A failed test takes a troubleshooting
note, and each room takes a comment.

### 3.1 `core` — Custom list

- Workflow `custom`. Every team has it. No repeat interval.
- Starts empty. The technician adds tests to the main list and creates their own named
  sections, for jobs the standard lists don't cover.

### 3.2 `av` — AV maintenance and commissioning

Workflows `maintenance` and `commissioning`. Repeat set by the team or per client (2.8).
Each room has a main list plus two optional sections, switched on per room (defaulting to
the previous room's choice).

**Preventative maintenance — main list (19)**

1. Correct Time and Date
2. Room Wake On Touch
3. Test call performed
4. Audio In room
5. Video In room
6. Audio to Remote participants
7. Video to Remote participants
8. Content video In room
9. Content video Remote participants
10. Content audio In room
11. Content audio Remote participants
12. Video quality
13. Audio quality
14. Cameras working as specified
15. Hearing Augmentation
16. TV Remote available
17. FW updated
18. Booking panel signed in with calendar displayed
19. BYOD

**Commissioning — main list (25).** The same 19 tests in a different order, plus six setup
checks:

- Test network connectivity to all AV devices
- Display image calibration and scaling
- Audio DSP routing and tuning
- Teams room account signed in
- Touch panel functionality check
- TV Volume turned down

**Room controls (9, both workflows):** Room ON/OFF · Source selection · Speaker Volume ·
Speaker Mute · Mic Volume · Mic Mute · Ceiling Mic LED Mute Sync · Camera Control · Camera
Presets

**Additional AV Sources (5, both workflows):** Signage · Apple TV · Foxtel · FTA STB · Sonos

### 3.3 `vic_rental` — Victorian rental safety checks (proposed)

**Electrical safety check (`vic_electrical_safety`, every 24 months, fixed).** Mirror
Energy Safe Victoria's report form (ESV-RTR-ESC 01.1) section for section, so the PDF looks
like the report Victorian electricians and agents already know. Consumer Affairs Victoria
requires the check to follow section 4 of AS/NZS 3019, and the record to show the
electrician's name and licence or registration number, the date, and the results including
repairs and actions taken. Most of it is one checklist for the whole property, not room by
room.

| Section | Tests | Recorded as |
|---|---|---|
| A. Installation | address; date of previous check | filled in from Pemcora's records |
| B. Extent of installation | main switchboard, main earthing system, kitchen, main bathroom, other bathrooms and ensuites, main bedroom, other bedrooms, living room, other living areas, laundry, garage, solar or battery system, electric water heater, dishwasher, electric room or space heaters, swimming pool equipment | included / not applicable / not included; pre-filled from the site's rooms |
| C. Visual inspection (20) | consumers mains, switchboards, exposed earth electrode, metallic water pipe bond, RCDs (safety switches), circuit protection (circuit breakers and fuses), socket-outlets, light fittings, installation wiring, electric water heater, air conditioners, space heaters, cooking equipment, dishwasher, exhaust fans, ceiling fans, washing machine or dryer, solar and other renewable systems, swimming pool equipment, vehicle chargers | checked / defect found / not applicable / not included |
| D1. Polarity and correct connections (12) | consumers mains, circuit protection, RCDs, socket-outlets, light fittings, electric water heater, air conditioners, cooking equipment, dishwasher, solar and other renewable systems, swimming pool equipment, vehicle chargers | checked / defect found / not applicable / not included |
| D2. Earth continuity (14) | mains earth conductor, switchboard enclosure, metallic water pipe bond, socket-outlets, light fittings, exhaust fans, ceiling fans, electric water heater, air conditioners, cooking equipment, dishwasher, solar and other renewable systems, swimming pool equipment, vehicle chargers | reading in ohms, or a note such as double insulated |
| D3. RCD testing (one row per RCD, repeated per item) | circuit protected, push-button test, time test, trip time | pass/fail; trip time in milliseconds |
| E. Smoke alarms | all correctly installed, working and tested to the manufacturer's instructions; next smoke alarm check due | yes/no; date filled in from the smoke alarm check |
| F. Observations and recommendations | each defect and what was done (repaired, replaced, retested) | text |
| Certification | electrician and business name, REC number, licence or registration number, inspection date, next check due, declaration, signature | from sign-off and Settings |

> **M.D.'s note (6 November):** a visual inspection or polarity row needs a way to record a
> defect. "Defect found" is added to C and D1. It counts as a fail: it takes a note, shows in
> red, and is listed with the visit's issues, as a failed RCD test is. The PDF can still print
> the row as ESV's form does, with the defect under section F.

ESV's form dates from 2021 and cites the 2007 edition of AS/NZS 3019, while Consumer Affairs
Victoria now uses the standard's newer title ("Periodic assessment"). Check the form is
still current before copying it.

**Smoke alarm safety check (`vic_smoke_alarm`, every 12 months, fixed).** Required for all
Victorian rentals since 25 November 2025.

For each alarm (repeated per item):

- Marked AS 3786
- Correctly installed
- Works when tested to the manufacturer's instructions
- Battery fitted and replaced where needed (a removable 9 V battery replaced every year)
- Hard-wired with a backup battery, if the building dates from after 1 August 1997
- Interconnected, if built after 1 May 2014 and more than one alarm is required
- Under 10 years old (fire services advise replacing alarms after 10 years)

For the whole property:

- At least one alarm on each level
- An alarm between each sleeping area and the rest of the house
- Renter given written information on how each alarm works and how to test it (the
  landlord's duty at the start of a tenancy; optional)
- Next check due date

### 3.4 `qld_electrical` — Queensland electrical and smoke alarm compliance (proposed)

**Smoke alarm compliance inspection (`qld_smoke_alarm`, every 12 months, fixed).** Rentals
also need it within 30 days before each lease starts or renews. All Queensland homes must
comply from 1 January 2027. The report doubles as the compliance certificate agents and
sellers ask for (sellers still lodge their own Form 24).

For each alarm (repeated per item):

- Photoelectric, marked AS 3786-2014
- No ionisation sensor
- Under 10 years old (manufacture date on the alarm)
- Hard-wired with a backup battery, or a sealed 10-year battery (a hard-wired alarm can
  only be replaced with another hard-wired one)
- Interconnected with every other alarm
- On the ceiling where practicable
- At least 300 mm from a wall-ceiling corner
- At least 300 mm from a light fitting
- At least 400 mm from an air-conditioning vent
- At least 400 mm from ceiling-fan blades
- Works when tested (replaced immediately if not)
- Cleaned

For each storey:

- An alarm in every bedroom
- An alarm in hallways connecting bedrooms to the rest of the dwelling, or between the
  bedrooms and the rest of the storey if there's no hallway
- On a storey without bedrooms, an alarm in the most likely path out of the dwelling
- All alarms sound together when one is set off
- Stairways, sloping ceilings and exposed beams placed as the Building Fire Safety
  Regulation 2008 requires

**Electrical safety check (`qld_electrical_safety`, every 24 months by default,
adjustable).** Starts with the `electrical_general` electrical safety check list (3.5).
Step G2 researches Queensland's own rules, such as safety switch requirements for rentals,
and adds them.

### 3.5 `electrical_general` — Electrical compliance baseline (proposed)

For electricians in states without their own pack yet. A baseline only: each state's own
rules replace it in step G2.

**Electrical safety check (`electrical_safety`, every 24 months by default, adjustable).**
The same sections and tests as the Victorian check in 3.3 (A to F and certification),
following AS/NZS 3019 periodic assessment, without the Victorian form's references.

**Smoke alarm check (`smoke_alarm_check`, every 12 months by default, adjustable).**

For each alarm (repeated per item):

- Marked AS 3786
- Correctly installed
- Works when tested to the manufacturer's instructions
- Battery fitted and replaced where needed
- Interconnected where required
- Under 10 years old

For the whole dwelling:

- At least one alarm on each storey
- Alarms between the bedrooms and the rest of the dwelling, and in hallways serving
  bedrooms, as the National Construction Code requires
- Next check due date

### 3.6 What the new packs need from the app

1. More answer types than PASS/FAIL/N/A: "not included", yes/no, and readings in ohms and
   milliseconds.
2. Sections repeated for each RCD and each smoke alarm, with results stored per item.
3. Sections that cover the whole property, since the electrical checks are mostly one
   checklist.
4. Coverage checks by room type, for "an alarm in every bedroom".
5. The electrician's licence or registration number and REC number, and a signature at
   sign-off.
6. Pre-filled details: the address, the previous check date and the next due dates all
   come from Pemcora's own records.
7. Queensland rentals are due within 30 days before each lease starts or renews. Pemcora
   doesn't store lease dates, so the 12-month repeat stands in for them (decision D10).

---

## 4. Build plan

### Phase A — Database (change the drafts before anything is applied)

#### A1. Amend `0006_editions.sql`

1. **Let a second device join an open visit.** Split `gate_visit_start()` into two
   triggers:
   - `gate_visit_pack()`, before insert: the pack check and the date checks in item 2
   - `count_visit_start()`, after insert: the monthly counter and the allowance check

   Because the counter now runs after the insert, the one-open-visit-per-site-and-check
   rule (`visits_one_open_per_kind_idx`) answers first. A second device starting the same
   visit gets a duplicate error (23505), and the app's `startVisit()` already turns that
   into "join the open visit". A different visit is still refused with 402. This was
   prototyped against the drafts and behaves exactly this way.
2. **Close the backdating loophole (2.12).**
   - Count every visit in the month of `now()` (Sydney), whatever `started_at` says.
   - Refuse `started_at` or `completed_at` more than 7 days before `now()`, or more than 1
     hour after it. Apply this when the row is inserted and when `completed_at` is first
     set.
   - Add `teams.import_open_until` and `teams.import_used_at`. Add
     `open_import_window(p_team_id)`: owner only, once per team, opens a 15-minute window.
     Inside the window, visits started in earlier months aren't counted and the date checks
     don't apply.
   - Update `src/lib/migrate.js` to open the window before importing, and to say so when an
     import has already been used.
3. **7-day payment grace.** Add `subscriptions.past_due_since timestamptz`. `team_is_pro()`
   treats `past_due` as Pro only while `now() < past_due_since + 7 days`.
4. **Pro until the end of the paid period.** Add `subscriptions.cancel_at timestamptz`.
   `team_is_pro()` returns false once `cancel_at` has passed, even if the webhook is late.
5. **Fixed and adjustable intervals.** Add `workflows.interval_fixed boolean not null
   default false`, true for `vic_electrical_safety`, `vic_smoke_alarm` and
   `qld_smoke_alarm`.
6. **Catalogue changes.**
   - Rename pack `qld_smoke` to `qld_electrical`, labelled "Queensland electrical and smoke
     alarm compliance", and add workflow `qld_electrical_safety` (24, not fixed).
   - Add pack `electrical_general` with workflows `electrical_safety` (24, not fixed) and
     `smoke_alarm_check` (12, not fixed).
   - Update the SQL tests and `data-model.md` for the rename.
7. **No silent AV.** `create_organisation()` refuses a provider team without a pack. The
   AV fallback stays only in `provision_team()`, for teams made by today's `create_team()`.
8. **Seat races (2.7).**
   - Add to `team_invites`: `invitee_name text not null default ''`, `cancelled_at
     timestamptz`, `cancel_reason text`. Give `create_invite()` an optional name argument.
   - Add table `team_notices (id, team_id, kind, payload jsonb, created_at, read_at)`.
     Owners and admins can read it and mark notices read. Nobody can write it directly;
     only functions and the billing webhook do.
   - One shared path for `join_team()`, `accept_invite()` and `consume_invite_on_confirm()`
     checks for a free seat with the plan row locked. If the team is full, it cancels the
     invitation (reason `no_seats`) and adds an `invite_cancelled_no_seats` notice naming
     the person.
   - `accept_invite()` and `join_team()` return a "team is full" result instead of raising
     an error, because raising would undo the cancellation and the notice. The
     confirmation trigger still never raises (0005's rule). `invite_preview()` reports
     cancelled invitations. `gate_team_seats()` stays as the last line of defence.
9. **Entitlements.** `team_entitlements()` also returns `past_due_until`, `cancel_at`,
   whether the team has used its import window, and the number of open visits (for the
   plan-ending banner).

#### A2. Amend `0007_compliance_and_reports.sql`

1. **Per-item results (no table change).** Document and use this shape:
   - ordinary sections: `results[sectionId][testId]`, as today
   - sections repeated per item, in a room: `visit_rooms.results[sectionId][assetId][testId]`
   - sections repeated per item, for the whole site:
     `visits.site_results.results[sectionId][assetId][testId]`
   - readings follow the same paths, with `{ value, unit }`
   - the template snapshot records each section's scope, so readers know which shape
     applies
2. **Due list.** Add `due_list(p_team_id, p_within_days default 60, p_expiry_months default
   3)`, for members only. It returns checks overdue or due within the window, sites with a
   regular interval but no visit yet ("not done yet"), and alarms with `expires_on` inside
   the expiry window (`removed_at is null`), each with client and site details. Add
   `assets.expiry_reminded_at`.
3. **Reminder switches.**
   - `team_settings.reminders_enabled` (admins), `clients.reminders_enabled`, and
     `compliance_items.reminders_enabled`, all default true
   - `compliance_items.reminder_token uuid unique default gen_random_uuid()`,
     `opted_out_at`, `opted_out_via`
   - `reminder_opt_out(p_token)`, callable without signing in: switches that item's
     reminders off, adds a `reminder_opt_out` notice for the provider, and returns only the
     provider name and site address for the confirmation page
4. **Regular intervals (2.8).**
   - Add table `workflow_intervals (id, team_id, workflow_id, client_id null,
     interval_months, updated_at)`, with one partial unique index for the team default
     (`client_id is null`) and one per client.
   - Members can read it. Admins write it only through `set_workflow_interval(p_team_id,
     p_workflow_id, p_client_id, p_months)`, which refuses fixed workflows.
   - `effective_interval(team, workflow, location)` is the client override, else the team
     default, else the workflow default.
   - `set_workflow_interval()` creates or updates items for every site in scope, sets
     `next_due_on` from the last completed visit of that workflow (null if there's none),
     and deactivates items when the interval is removed.
   - `advance_compliance()` uses `effective_interval()`, so new sites get an item on their
     first completed visit.
5. **Hand-entered checks.** Add a before insert or update trigger on `compliance_items`.
   When `last_done_on` is set or changes and `next_due_on` wasn't changed in the same
   write, set `next_due_on = last_done_on + interval_months` and clear `last_reminded_at`.
   Do the same when `interval_months` changes. `advance_compliance()` and
   `_file_delivery()` set both dates themselves, so they're unaffected.
6. **Report link expiry.**
   - Add `report_deliveries.link_expires_at timestamptz not null default now() + interval
     '90 days'`.
   - `report_preview()` gains a `status` column: `ok`, `expired` or `saved`. It returns
     content only for `ok`, and just the provider name for `expired`.
   - Add `resend_report(p_delivery_id)` for the sending team: it issues a new token, resets
     the expiry, and returns the row for the Edge Function to email.
   - `claim_report()` is unchanged and still works after expiry.
7. **Licence numbers and sign-off.**
   - Add `member_prefs.licence_number text not null default ''`.
   - The company details (`team_settings.company`) gain `licence_number` and `rec_number`
     in the app; they're JSON, so no column change.
   - Add `visits.signoff jsonb`: `{ technician, licence_number, signed_at, signature }`,
     where the signature is an SVG path under 50 KB. It's stored with the visit, so it
     works on Free, unlike the Pro-only photo folder.
   - `send_report()` copies `signoff` from the visit row into the database-filled part of
     the report.

#### A3. Extend the SQL tests

Add checks to `docs/editions/test/run_tests.py` for:

- the second device joining an open visit after the allowance is used, and a different
  visit being refused
- counting by server time; dates outside the 7-day window refused; the import window
  (owner only, once, 15 minutes, history not counted)
- the 7-day grace (Pro on day 6, Free on day 8) and `cancel_at`
- the catalogue rename and new packs; `create_organisation()` refusing a provider with no
  pack
- seat races: cancelled invitation, notice naming the person, "team is full" result
- `due_list()` including expiring alarms and "not done yet" sites
- the reminder switches and `reminder_opt_out()`
- `workflow_intervals`: team default, client override, fixed workflows refused, due dates
  recalculated
- hand-entered checks getting a next due date
- link expiry states, `resend_report()` switching off the old token, saving after expiry
- `signoff` reaching the delivered report

#### A3b. Fixes from the security re-check

The pre-A4 security review's findings, and the review notes M.D. decided, are fixed in commit
`41f7cc7`. A re-check of that commit found seven defects in what it added (R1–R7), and
checking the re-check turned up two more cases (items 8 and 9 below, and the second half of
item 2). Fix them all in the two drafts.

1. **The 7-day window for correcting a completion date must not slide** (R1). It runs from the
   current completion date, so correcting the date every six days keeps it open for good, and
   one visit can be sent again as a fresh inspection without being counted. Add
   `visits.completion_recorded_at`, set by the database when the visit is first completed and
   never by the client. Measure the 7 days from it, or from the completion date if that is
   earlier.
2. **A client's emailed opt-out must outlive the check's row** (R2). Deleting the check and
   adding it back, or the next completed visit adding it back, turns reminders on again. Keep
   opt-outs in a table only `reminder_opt_out()` writes, and have every new check row take its
   opt-out from there. Key that table on the team, the recipient's email address, the site's
   address and the check, not on the site's row. Deleting the site and adding it back at the
   same address must not erase the opt-out either, and the re-check's own fix doesn't cover
   that case. `daily-reminders` (F1) checks the same table before it sends.
3. **Sending back the sign-off the app holds is not a new sign-off** (R3). `stamp_signoff()`
   compares the sign-off without its stamps, and compares `signed_at` as a time. If nothing
   changed it keeps the stored one, so `signed_by` keeps saying who signed, not who saved last.
4. **A reopened visit's start can't move past the completion date it will get back** (R4).
   When the start changes, check it against `coalesce(completed_at, first_completed_at)`. Don't
   also run the order check where a reopened visit gets its date back: a visit from before 0006
   whose dates are already out of order could then never be completed again once reopened.
5. **The app's usual upsert of a check must work** (R5). An upsert writes every column back,
   and Postgres asks for UPDATE on all of them, so grant UPDATE on `team_id`, `location_id`,
   `obligation` and `satisfied_by` too. Refuse changing the first three in a trigger, as
   visits do. `satisfied_by` may only be cleared or set to the check's own workflow, which
   is what `set_workflow_interval()` does; otherwise a cheap custom visit could keep a legal
   check up to date.
6. **A completed visit with no first completion on record still keeps its date** (R6), for
   rows written with the triggers off or between 0006's backfill and its triggers.
   `gate_visit_dates()` takes `coalesce(old.first_completed_at, old.completed_at)`, which also
   lets the backfill work on a re-run.
7. **Re-running 0006 on its own must keep 0007's `pack_in_use()`** (R7). Create it in 0006 only
   if it isn't there yet.
8. **Inside the import window, today's work still counts** (M.D. confirmed). A visit
   "started" before this month but completed in the last 7 days is current work, not
   history, so count it whether or not the window is open. Without this, one window lets a
   team bring in any number of such visits, uncounted and dated today.
9. **Clients, sites, floors and rooms keep their team** (from 0001). A member of two teams can
   move one of them into the other team and leave its children behind in the old one. Lock
   `team_id` on them, as visits now are.

Done when every item has a check in `run_tests.py` that fails on `41f7cc7` and passes with its
fix, both drafts apply twice, and the 255 existing checks still pass.

A second re-check, of the step's own commit, found three more gaps (S1–S3), fixed in the same
step:

- One write that moves a reopened visit's start and completes it is checked against the
  date it will end with, the first completion date, not the one the app sent.
- The `satisfied_by` rule applies when a check is added, not only when it is edited.
- Opt-out keys ignore doubled and surrounding spaces as well as case (`opt_out_key()`), so an
  address typed again with a stray space still matches.

#### A4. Apply

1. Move the drafts into `supabase/migrations/` as `0006_editions.sql` and
   `0007_compliance_and_reports.sql`.
2. With M.D.'s go-ahead, run them in the Supabase SQL editor. Check each verification
   result; the existing team should read `pro · comped · av`, and 0007's
   `cross_team_rows` must be 0 (any other number is old data to look at by hand). 0006
   replaces each team's 6-character join code with a 12-character one; nothing in the app
   shows the code.
3. In Dashboard → Storage, give the `evidence` bucket a size limit and image types only;
   0007 sets the `reports` bucket's limits itself.
4. Run `tests/rls.mjs` and the existing suites. Limits stay off.
5. Run the security advisor. Signed out, only `email_is_registered`, `invite_preview`,
   `report_preview` and `reminder_opt_out` should be callable. It also lists 11 older
   functions; step B5 deals with them.

### Phase B — App foundations

#### B1. Pack files

- Create `src/data/packs/{core,av,vic_rental,qld_electrical,electrical_general}.js`. Each
  exports the pack id and label, its workflows (id, label, page config like
  `PreventativeMaintenance.jsx`), and template seeds.
- Move the AV lists from `testLists.js` unchanged.
- Share common lists between packs in code, such as the AS/NZS 3019 electrical list.
- `templateStore.seed(kind)` looks the workflow up in a pack registry instead of today's
  if/else.
- Done when: every workflow in the database catalogue has a pack file entry, and the AV
  suites pass unchanged.

#### B2. Template schema (backward compatible)

- `test.type`: `check` (PASS/FAIL/N/A, the default), `choice` (custom options such as
  checked / not applicable / not included), `yesno`, `measure` (`{ unit, min, max }` with
  an optional pass/fail rule) and `text`.
- `section.scope`: `room` (the default), `site`, or `item` with an `assetType`.
- `section.roomTypes`: switches a section on automatically in those room types.
- Coverage rules, for example `{ roomTypes: ['bedroom'], assetType: 'smoke_alarm', min: 1
  }`.
- The Excel export and the report snapshot handle every type.
- Done when: existing AV templates load and export exactly as before, and a test template
  using every type round-trips through the store.
- Decided with M.D. before building it (`src/lib/testTypes.js` holds the rules):
  - Answers: `check` keeps PASS/FAIL/N/A; `choice` the option's text, never a fail;
    `yesno` YES/NO/N/A, and a **No is a fail** that opens the note box, as FAIL does in the
    AV checks; `measure` keeps `{ value, unit }` under `readings`, plus PASS/FAIL when the
    test has a min or max; `text` what was typed.
  - Whole-site and per-item sections live in `visits.site_results`, one whole-site step.
    An item may be pinned to a room, and coverage uses those pins with the rooms' types.
    A2's per-room item path stays unused until a pack needs it.
  - B2 adds a pure `buildReportSnapshot()` (`src/lib/reportSnapshot.js`); the Excel export
    is built from it, and D2 sends it.
  - B2 stops at the template, the helpers, the export and the snapshot. Loading and saving
    readings and whole-site results, and room types, are in C1.

> **M.D.'s note (fail notes on electrical checks):** a failed test's note box on an
> electrical check offers suggested answers, and the electrician can change the wording:
> "Test fail – does not comply, repair/replacement mandatory", "Test fail – still
> complies, repair/replacement recommended within X days/months", and "Minor defect –
> still complies, repair/replacement requires major work" (for a repair that needs other
> trades such as renderers, painters or cabinet makers).

- The suggestions are the template's `failNotes`, seeded on the electrical safety checks
  (`ELECTRICAL_FAIL_NOTES`), so each team's copy can be reworded. Choosing one fills the
  note, which the electrician then edits (C1).

> **M.D.'s note (fail notes on smoke alarms):** a failed smoke alarm's note is for the
> reason why it failed. If a smoke alarm fails, it has to be replaced. (M.D. then limited
> "has to be replaced" to tests where the alarm itself is at fault.)

- The smoke alarm checks have no suggested wording. Every failed test's note gives the
  reason.
- Tests where the alarm itself is at fault carry `onFail: 'replace'`, and the report prints
  the reason and "Has to be replaced": the AS 3786 marking, photoelectric, no ionisation
  sensor, under 10 years old, hard-wired or sealed battery, and works when tested.
- Every other test takes an ordinary note, because something else fixes it: correctly
  installed, the battery, interconnection, on the ceiling, the 300 mm and 400 mm distances,
  and cleaned. So do the whole-property tests, such as an alarm on each level.
- A licensed electrician's check of the lists should confirm this split, and whether the
  placement tests should be able to fail at all.

**B2 review (commit b5c30f4), fixed in B2b.** What the review changed:

- A check done entirely in the whole-site step lists no unopened rooms, rather than calling
  each one "Not tested". A check with room work still lists them all.
- The snapshot and the export cover the items at the site when the visit finished, plus any
  item answered during it, so a report exported later doesn't change. An open visit speaks
  for now. The snapshot therefore takes all the site's assets, removed ones included.
- Whole-site fails count in Home (`siteFails`). A note still holding `[timeframe]` counts as
  unwritten, and the snapshot marks it `unfinished`.
- The new workflows name their own Excel worksheet (`sheetName`). AV and custom reports stay
  on "PM Report".

#### B3. Offline and multiple devices (M.D.'s note in 2.2)

- Save the cache's unsaved changes (the data and the last-synced snapshot) to IndexedDB on
  every change, and restore them on load before reading from Supabase.
- Retry saving when the connection returns (the `online` event) and on a timer.
- Show "Saved", "Saving" or "Offline: changes are kept on this device".
- **Starting a visit online** waits for the database to accept it before the visit opens.
  Today Pemcora creates the visit in the app and saves it about 600 ms later; if that save
  were refused, the app would retry it on every save, and changes waiting behind it
  wouldn't save either.
- **Starting a visit offline** is allowed, and it's checked when the device reconnects.
- **Same visit started on another device** (duplicate error 23505): take the server's open
  visit id, merge anything entered locally test by test (newest edit wins on the same test),
  and carry on. But if that open visit is a reopened one (it has a `first_completed_at`),
  don't join it: it keeps its first completion date, so this inspection would be recorded
  under last year's. Say a correction to an earlier visit is still open, and finish that
  first.
- **Refused start** (402): move the visit out of the save queue into a "Not saved" area on
  the device, keep everything else saving, and retry it after an upgrade.
- Done when tests cover: a reload with unsaved changes, a dropped connection mid-visit, a
  visit continued the next day, two devices on the same visit, and a refused offline
  start.
- Decided with M.D. before building it:
  - **Merging is test by test, not room by room,** because entered data has to remain: ten
    answers on one device and nine on another make nineteen. The newest edit wins only on
    the same test, and two different comments or notes are both kept. The same merge runs
    whenever a save finds a room someone else has changed, online or not.
  - **Dates the database refuses** (more than 7 days back, or a device clock running fast)
    go to "Not saved" with the reason. The date is never changed automatically, and Excel
    export still works. The one-time import can't pick these up, so such a visit stays on
    the device until it's discarded.
  - **Signing out** with nothing unsaved wipes the device copy. With unsaved work it asks
    whether to keep it (it's sent at the next sign-in on that device) or discard it, and says
    that anyone using that browser could read it.
  - **Opening with no signal** is added as step B3b.
- What the code review of today's saving found, all fixed here: an edit made during a save was
  never sent while the status said saved; a connection dropped partway through a new client
  jammed saving for good; joining an open visit was half built; one refused write stopped all
  the others (a plain member on a team with unseeded lists couldn't save field work at all);
  and nothing on screen showed whether a save had worked.
- A visit finished offline goes in finished, so the open-visit index has nothing to say about
  it: it's an inspection of its own, even with another visit open at the site.
- Found by the first live run of `tests/offline-e2e.mjs`, during B5: when a room, visit,
  floor, site or client has been deleted on another device, the real database's security
  rules refuse a save under it as "not allowed" before its foreign key can say "missing". The
  device showed "Save failed" and tried again forever, where it should have kept the answers
  without their room, or held the visit. `api.js` now looks for the parent when a save is
  refused that way, and reports one that's gone as gone. The stand-in had answered "missing"
  all along, which is why only the live run could find it.
- Found by the same run: a device that held a visit as finished, while another device had
  reopened it for a correction, kept its own finished copy when the database handed it the
  open one. Its next save finished the visit again and sent its old answers back over the
  correction. It now keeps the database's copy. `tests/save-queue.mjs` covers it.
- Found by the second live run: Sign out ended the person's login on every device, because
  the login library does that unless told otherwise. Signing out of the office PC signed the
  same person out of a phone mid-visit within the hour. It now ends this device's login only
  (M.D.'s decision, 3 November), and the dialog says the other devices stay signed in.
  `tests/offline-open.mjs` holds the app to it, and `tests/offline-e2e.mjs` checks against the
  real Auth server that the account's other logins still renew. Signing out a lost device from
  another one is step C5.
- Found by the live runs of `tests/supabase-e2e.mjs` and `tests/migrate-e2e.mjs`: a team's test
  lists are filled in from the pack file on first read, which happens while a page draws, and
  that write told the header's save status at once. React logged it as an update during another
  component's render. The data was always right. The write now keeps its news until the render
  is over, and `tests/offline.mjs` fails on anything the app logs as an error.

#### B3b. Opening with no signal

- A service worker keeps the app's own files, never data or logins, so the app opens with no
  connection. The main page always comes from the network when there is one, so a deploy
  still reaches people.
- With no connection the app uses the last known team and data, and a login that can't be
  renewed offline doesn't drop to the sign-in screen. Nothing about that is a login: it holds
  no token and the database refuses it everything, so it only opens what the device has.
- Fixed along the way: the team list reloaded every time the login token renewed, about once
  an hour, which took the whole app down to a spinner and back in the middle of whatever
  someone was doing.

#### B4. Entitlements in the app

- Read `team_entitlements()` when the app opens and after each visit starts.
- Tag each `nav.js` entry with its pack, and have `SideNav` show only the team's packs.
  Landlord and agency teams get their own navigation (Properties, Reports, Due).
- Add the usage indicator on visit pages, the upgrade sheet (2.11), and the banners for
  past due and plan ending.
- Done when: a team without a pack doesn't see its pages, and a 402 shows the upgrade sheet
  while any other error shows "Save failed".

> **M.D.'s note (decided at B4):** while the limits are off, nothing talks about the
> allowance: no usage line and no "Upgrade to start". Landlord and agency navigation gets its
> three entries now, each with a holding page saying what will appear there. A visit refused
> in the background never pops a sheet: the "Not saved" notice gets an "Upgrade" button. A
> refusal right after pressing Start shows the sheet at once.

- How it came out:
  - **Hiding pages by pack doesn't depend on the limits.** It's about what a team does, not
    what it pays. A hidden page's address goes Home, unless the team has visits of that kind
    (2.3): then it opens so they can be read, and starting a new one gets the sheet.
  - **"Upgrade to start" still asks the database.** A second device has to be able to join an
    open visit with the allowance used up (2.5), and a refused attempt uses nothing. Offline,
    it opens and is checked on reconnecting, like any offline start.
  - **Not knowing hides nothing.** Until the first answer arrives, or on a project without
    the function, every page shows. A device that has never seen the team's plan waits up to
    3 seconds for it, so a landlord's first screen isn't an inspector's menu.
  - **Allowance or pack** is told apart by what the team holds, never the message text.
  - **Nobody can reach the sheet on the live site yet**, since nothing is refused until E6.
    "Upgrade to Pro" calls `startUpgrade()` in `src/lib/entitlements.js`, and until E1
    connects it to checkout it says upgrading isn't available yet. `afterUpgrade()` refreshes
    the entitlements, saves what the plan refused and confirms "You're on Pro. Your visit is
    saved." It's built and tested, and E1 calls it.
  - **`send-invite` changed:** it now passes on the refusal's code and hint, which it used to
    drop. Until M.D. deploys it, a full team gets the plain error message, not the sheet. That
    can't happen until E6 either, so it's on the E6 list.

#### B5. Sign-up (M.D.'s note in 2.3)

- Team Setup calls `create_organisation()`.
- Ask what the team does (AV integration, electrical work, landlord, property management)
  and which state it's in, then show the matched starter pack for confirmation, with a way
  to change it.
- On the same screen, offer the other packs as add-ons with prices, a "No add-on" choice
  selected by default, and "You can add packs any time."
- Until billing exists (Phase E), the add-on choices are shown but only noted. Step E1
  connects them to checkout.
- The upgrade sheet offers to swap the starter pack while the team hasn't used it (2.11),
  using the same picker. B4 left that for here.
- Decide with M.D. whether landlords and agencies can sign up before D4, since their pages
  only say what's coming until then (Due in C4, Properties and Reports in D4).
- "AV Service" is hard-coded under the name on the brand plate and the sign-in screen
  (`BrandPlate.jsx`, `GateLayout.jsx`). It needs changing once a team that isn't AV can exist.
- Close the older `SECURITY DEFINER` functions to signed-out callers, in a new migration on
  top of 0007. The A4 security advisor found `anon` can still call `all_members_overview`,
  `create_team`, `is_team_admin`, `is_team_member`, `is_team_owner`, `move_member`,
  `my_teams`, `set_member_role`, `team_members_list` and `transfer_ownership`. Each one
  already refuses a signed-out caller inside, so this adds the second lock: revoke `anon`'s
  `EXECUTE` on those, and everyone's on the trigger function `consume_invite_on_confirm`.
  `email_is_registered`, `invite_preview`, `report_preview` and `reminder_opt_out` stay
  public for the sign-in, invite, report link and opt-out pages. Every policy is
  `to authenticated`, and those four run as their owner, so no signed-out page starts
  failing. M.D. applies it.
- Done when: each row of the starter mapping table in 2.3 produces the right pack, a
  landlord gets no pack, the SQL suite shows the older functions refuse `anon` while the
  four public ones still answer, and the security advisor lists only those four as callable
  signed out.

> **M.D.'s note (decided at B5):** until the rest is ready, only AV integration can be chosen
> on the live site. Electrical work, Landlord and Property management show "Coming soon".
> Add-ons show no prices until E1, and a choice is saved on the team for E1 to pick up.
> Settings gets a "Your pack" card, for a team that took the wrong pack. Only owners and
> admins can delete a report record.

- How it came out:
  - **What opens when.** An inspecting team's choice opens when `proposed` comes off its
    pack, one state at a time, which also puts that pack on offer as an add-on and for
    swapping. Landlords and property managers open at D4, by switching `receiving` on in
    `OPEN_NOW` (`src/lib/signup.js`). Every path is built and tested with them open, so the
    2.3 table is proved by the tests rather than on the live site.
  - **Nobody who stops at "Coming soon" gets a team.** They have an account, and can sign out.
  - **The Teams page's "Create a team" asks the same questions**, because it used to call
    `create_team()` and silently give AV, which 2.3 forbids. Nothing in the app calls
    `create_team()` now. It and its AV fallback stay until E6, since test suites still use
    them and an open tab on an older build could too.
  - **State** is only asked of electricians, the one row of the table that depends on it. It's
    kept in `teams.state`, which G2 needs to find a state's teams when its own pack is released.
  - **A team is no longer made without asking.** That also ends a quiet hazard: a team list
    that came back empty for any reason used to make a second team.
  - **The sign-up function is its own overload with no defaults**, so a call with up to four
    arguments still means 0006's, and re-running 0006 can't leave two functions a call could
    mean either of.
  - **Swapping from the sheet is one button**, not the picker, because the sheet already knows
    which pack is missing. The picker is on the "Your pack" card and at sign-up.
  - **`0008` goes on before Phase B merges**, because the new sign-up screen calls it. Nothing
    already live depends on what it closes. It closes `set_updated_at()` as well, which the
    A4 list missed because it isn't `SECURITY DEFINER`. Revoking from `anon` alone would have
    done nothing, since these functions were also open through `PUBLIC`.
  - **After M.D. applies it:** run `tests/rls.mjs`, which checks through the real API that
    signed-out calls are refused, and look at the security advisor, which is the last part of
    "done when". Neither can run until then.

### Phase C — Field work

#### C1. Workflow page

- A whole-site step for `site` sections.
- Sections repeated per item, listing the site's items of that type, with "Add item"
  inline.
- Inputs for readings, with units.
- Coverage warnings, such as "Bedroom 3 has no smoke alarm".
- An outcome declaration at sign-off (compliant or non-compliant).
- Load and save `visit_rooms.readings` and `visits.site_results` through the cache and
  the Supabase adapter (B2 left them out on purpose). Whole-site results need the same
  merging as rooms (`mergeRoom`, B3), and `getVisitRoom` needs to read `readings`.
- A room type on each room in the client and room editors, saved to `rooms.room_type`,
  so `section.roomTypes` and the coverage warnings have something to read (B2).
- A No, or a reading outside its limits, opens the note box as FAIL does. Where the
  template has `failNotes`, the box offers them: choosing one fills the note, which stays
  editable. The Settings list editor lets an admin reword the suggestions (M.D.'s note in
  B2). Choosing the one with `[timeframe]` asks for the timeframe; finishing the visit
  refuses a note that still holds it (`noteIsFinished`).
- On the smoke alarm checks, the note box asks why it failed. On a test with
  `onFail: 'replace'`, it also says the alarm has to be replaced and offers C2's replace
  flow (M.D.'s note in B2).
- Whole-site fails show on the visit's room list (`siteFails`). Home's `KIND_LABEL` and
  `KIND_PATH` list only the three workflows today, so another workflow's visit would show as
  Preventative Maintenance; take them from the pack registry.
- Sign-off with the technician's name, their licence number filled in, and a signature
  pad; saved to `visits.signoff`.
- After completing a reopened visit, show the completion date the database kept (its first
  one), not the device's.
- Decided with M.D. before building it (3 November):
  - Six commits: C1 readings, whole-site results, room types and the kept completion date
    through the cache and the Supabase adapter; C1b equipment items through the same; C1c
    room types in the editors, and routes, navigation and Home's labels from the pack
    registry; C1d typed answers and fail notes; C1e the whole-site step; C1f sign-off.
  - Nothing in the app read or wrote `assets` before C1, and "Add item" and the coverage
    warnings need it, so C1b adds reading items, adding them and pinning them to a room.
    C2 builds the equipment panel on top.
  - A failed test with `onFail: 'replace'` says the alarm has to be replaced. The Replace
    button arrives with C2's replace flow.
  - Only the electrical and smoke alarm workflows ask for an outcome and a sign-off. AV and
    Custom List finish exactly as today.
  - The room type field shows only for a team holding a pack that defines room types, so an
    AV team's editors are unchanged.
  - The licence number fills in from the technician's own `member_prefs.licence_number`,
    which C3 lets them set. Until then it starts blank and is typed at sign-off.
- How C1 (the data) came out:
  - The whole-site step is saved on the visit only when it changed, and merged first if
    another device changed it, as a room is: item by item, then test by test.
  - Finishing a reopened visit shows its first completion date straight away, offline too.
    The database's answer has the last word, for a device that didn't know the visit had
    one.
  - Found while testing: when two devices' lists named a section differently underneath, a
    test only the other device's list had was kept but never shown. It now joins the list.
- How C1b (equipment items) came out:
  - Each site in the app's data holds its items, removed ones included, read for the whole
    team in one request when the app loads.
  - An edit sends only the fields that changed, so two devices editing different things
    about the same alarm both keep theirs. On the same field, the last save wins.
  - An item's added date is the device's, so one added offline during a visit still stood
    at the site when that visit finished.
  - A room deleted on this device or another leaves its items at the site, unpinned, as the
    database's foreign key does. An edit to an item deleted with its site is dropped, so it
    can't jam saving.
- How C1c (room types, pages from the registry) came out:
  - Each workflow's page, its name and its place in the navigation come from its pack file
    (`nav`), and Home names and links every visit from there. The AV pages keep their
    routes, names and order. Every other workflow uses one `src/pages/Workflow.jsx`.
  - A pack still marked `proposed` is never assumed, even while the app doesn't know what
    the team holds: its pages and room types show only to a team known to hold it. On the
    live site that is a team M.D. gives it to, so nobody else sees the unchecked lists.
  - The packs that check rooms by type share one list of a home's rooms
    (`shared/roomTypes.js`): bedroom, hallway, living area, kitchen, bathroom or ensuite,
    laundry, garage, stairway, other. The electrician's check of the lists covers it too.
  - A room opened for the first time switches on the room sections its type names, on top
    of the last room's choice. No list uses that yet.
- How C1d (answers and fail notes) came out:
  - One answer input for every type (`AnswerInput.jsx`), shared by rooms and the whole-site
    step. A PASS / FAIL / N/A row is laid out exactly as before. A reading is typed as text,
    so "> 999" can be recorded, and only a number is judged against the test's limits.
  - The note box (`FailNote.jsx`) offers the list's suggestions while the note is empty,
    and again on request. Choosing one keeps anything already typed, under it.
  - An open visit with a note still saying [timeframe] can't be finished, by Finish or by
    exporting, and says which room. A note in a section switched off doesn't count, since
    nobody can see it there to finish it.
  - Settings shows a tab for every list the team uses, and the suggestions under a list that
    has them. Each typed test shows what it asks for, such as "Reading (Ω)". The editor
    renames, reorders and removes tests; their types are the pack's.
- How C1e (the whole-site step) came out:
  - The visit's room list starts with a "Whole site" row whenever the list has whole-site or
    per-item sections, with its fails on it. A check with nothing to do room by room opens
    straight onto it from Continue, and Home's flag for its unnoted fails goes there too.
  - Each section repeated per item lists the site's items of its type, and any removed
    since that this visit answered for. "Add smoke alarm" (or RCD) adds one there and then,
    named and pinned to a room or not. C2's equipment panel edits and replaces them.
  - The rooms a coverage rule names, with too few items pinned to them, are listed on the
    room list and in the whole-site step: "Bedroom 2 has no smoke alarm".
  - On the smoke alarm checks every fail's note asks "Why did it fail?" (`notePrompt`), and
    a test with `onFail: 'replace'` says the alarm has to be replaced. The report already
    printed that (B2c).
  - The report gets the site's items, removed ones included, so it names each alarm.
- How C1f (sign-off) came out:
  - The electrical and smoke alarm workflows are finished by signing off (`signoff` in their
    pack page). Finish visit, and Export report on an open visit, open the sign-off: the
    outcome (compliant or non-compliant), the name, the licence or registration number and a
    signature. All four are needed. AV and Custom List finish exactly as before.
  - The outcome is the technician's declaration, not a count of fails; the dialog says how
    many failed and that a fault fixed on the spot still leaves the property compliant.
  - The signature is one SVG path in a 600 × 180 box, a few kilobytes, so it fits the
    database's 50 KB limit on every plan.
  - A correction is signed again, starting from what was signed before.
  - The Excel report gains "Outcome" and "Signed off by" rows when a visit has them.
  - The licence number fills in from the technician's own `member_prefs.licence_number`.
    Nothing can set it until C3, so for now it is typed at sign-off.

#### C2. Equipment panel per site

- List, add and edit items, using the pack's fields for `attributes`.
- Replacing an item marks the old one removed and adds the new one.
- Expiry dates, and a photo of the label on Pro.
- Give the report snapshot and the Excel export all the site's assets, removed ones
  included, with `createdAt` and `removedAt`, so they can work out what stood there at the
  visit.
- Decided with M.D. before building it (3 November):
  - Four commits: C2 each item type's own fields and the equipment panel; C2b replacing an
    item, in the panel and from a failed alarm's note; C2c the label photo; C2d every item in
    the report and the Excel export.
  - The panel is on the site's page of each workflow whose list tests items one by one. AV
    pages and Edit Client are unchanged.
  - A label photo needs a connection for now. Everything else about an item saves offline as
    usual (section 6).
  - No AV item types yet: smoke alarms and RCDs are the only ones, so AV is unchanged.
- How C2 (fields and the panel) came out:
  - Each type's own fields are in `shared/assetTypes.js`, kept in `assets.attributes` under
    their id. A smoke alarm records its sensor, power, whether it's interconnected, whether
    it's marked AS 3786-2014, and its manufacture date; an RCD the circuits it protects, its
    rated trip current and whether it's an RCBO. They're proposals, like the lists, and go to
    the electrician with them.
  - Entering a smoke alarm's manufacture date fills in its expiry ten years on. A typed expiry
    is left alone.
  - The panel lists the site's items of each type the list tests, with their room and expiry.
    One expired, or expiring within three months, is flagged as the Due page will flag it.
    Removed ones stay on record under "Removed".
  - A field set back to "Not recorded" is cleared, and an attribute the form doesn't know about,
    such as one a later version adds, survives an edit.
- How C2b (replacing) came out:
  - Replace, in the panel's edit form or on a failed alarm's note, asks for the new item's
    details, starting from the old one's name and room. The old one is removed and the new one
    added at the same moment, so a report always has exactly one of them standing. The new one
    remembers what it replaced (`attributes.replaces`).
  - In the whole-site step the old alarm keeps its fail and its note, named "(replaced)", and
    the new one is there to test. Its note then says what replaced it.
  - The panel can also remove an item with nothing in its place, after asking, for one taken
    away or added by mistake. It stays on record as removed, never deleted.
- How C2c (the label photo) came out:
  - The first file the app uploads. Editing an item that's already saved offers "Add label
    photo". The photo is made small on the device first (1600 px on its long edge, JPEG at
    about 70%, as D1 embeds them), then its `attachments` record goes in, then the file, to
    `evidence/<team>/assets/<item>/…`. A file that fails to upload takes its record with it.
  - The record goes first because that's where the plan refuses, with the code the upgrade
    sheet looks for (2.11); the bucket's own refusal is a bare 403. The sheet says the item
    itself is saved.
  - A "Pro" tag shows beside it only once the limits are on (E6) and the team isn't Pro.
  - The page shows the newest photo through a link that lasts five minutes.
  - With no signal it says it needs a connection and sends nothing. An item not yet saved is
    sent first; a photo can't point at an item the database doesn't have.
- How C2d (the report's equipment) came out:
  - The page has handed the report every item at the site, removed ones included, since C1e.
    The snapshot's `equipment` now lists those standing when the visit finished and those taken
    out during it. Each says when it went in and came out (`createdAt`, `removedAt`), whether
    it's in place, replaced or removed, what it replaced or was replaced by, and its own fields
    in words (`details`).
  - Only the item types the visit's list tests are listed, so an electrical check doesn't list
    the smoke alarms, and an AV report has none.
  - The Excel export has an Equipment part after the whole-site results: each item under its
    name and room, with what was recorded about it. An alarm expired by the day of the visit
    is marked in the fail colour, and a replaced one says when.
  - An item gone by the end of the visit is named "(replaced)" or "(removed)" in the whole-site
    results too, so it isn't confused with the one put in its place under the same name.
  - Photos aren't in the Excel export; D1's PDF embeds them.

#### C3. Settings and client pages

- Company details: licence and REC numbers.
- Each technician's own licence number, in their member settings.
- The team-wide reminders switch.
- AV settings: "Regular PM visit: every N months" (the team default).
- Client page: "PM visits every N months" or "Use team default", the client's reminders
  switch, and the contact name, email and phone that reports and reminders go to.
- Decided with M.D. before building it (4 November):
  - Three commits: C3 the licence numbers and the team's reminders switch in Settings; C3b
    each client's contact and reminders switch; C3c how often recurring checks are due, as a
    team default and per client.
  - "Every N months" is offered for every check whose interval the law doesn't fix and that
    recurs: PM, QLD electrical safety, and the baseline electrical and smoke alarm checks,
    each only to a team using it. Commissioning and Custom List never recur.
  - A client's contact, reminders and intervals are set on Edit Client, once the client is
    picked. New Client is unchanged.
- How C3 (Settings) came out:
  - A team with a check that's signed off records the business's licence and REC numbers
    with its company details (`team_settings.company.licence_number`, `rec_number`). They
    print beside its contact details on every report. An AV team isn't asked for them.
  - Each technician's own licence number is set under Technician (`member_prefs`), and fills
    in the sign-off. Saving it never blanks their technician name, or the other way round.
  - "Send re-check reminders" switches reminders off for the whole team
    (`team_settings.reminders_enabled`), admins only, as the company details are. It says
    the emails start in a later update, since F sends them.
- How C3b (a client's contact) came out:
  - Picking a client on Edit Client shows a Contact card above its sites: the contact's
    name, email and phone, and "Send this client re-check reminders". They save as they're
    typed, offline too, through the cache like the rest of the client.
  - Only what changed is sent, trimmed, so two devices changing different details both keep
    theirs. A new client's contact follows it in.
  - An address that doesn't look like an email says so, but is kept: it's the technician's
    to fix. With the team's reminders off, the card says none go out.
- How C3c (how often checks are due) came out:
  - Each recurring workflow's pack file now gives its interval as the catalogue has it
    (`interval: { months, fixed }`), and `tests/packs.mjs` holds the two to each other. PM
    recurs with no default; Commissioning and Custom List have none.
  - Settings has "How often checks are due": every N months for each recurring check the team
    uses, left blank for the pack's default. A check the law fixes says so, with its interval,
    and can't be changed. Edit Client's card has the same for that client, left blank for the
    team's default.
  - Saving calls `set_workflow_interval()`, which moves the due dates of every site it covers.
    So it needs a connection and an owner or admin, like Teams, and says so; a client added
    offline is sent first. Nothing is saved on the device.

#### C4. Due page

- From `due_list()`: overdue first, then due within 60 days, then "not done yet", then
  alarms expiring in the next 3 months.
- Filter by client.
- Each check has its own reminders switch, and the page shows checks a client has marked
  "no longer needed". It takes that from `reminder_opted_out()`, not from the check's own
  switch, which a team can make read "on" again by re-creating the check while the
  contact's email is blank.
- Decided with M.D. before building it (4 November):
  - `reminder_opted_out()` and the opt-out list are closed to signed-in users, and
    `due_list()` doesn't say who opted out, so the page can't follow the bullet above as the
    database stands. A new migration, 0009, adds a read-only function for team members that
    asks `reminder_opted_out()`. M.D. applies it; until then the page works without
    opt-outs.
  - Two commits: C4 the page; C4b each check's reminders switch and "no longer needed", with
    0009.
  - With no signal the page shows the last list this device was given, saying when, with the
    switches off until the connection is back.
- How C4 (the page) came out:
  - "Due" sits under Home for a team that inspects, at `#/checks-due`: a landlord's Due page
    keeps `#/due`. It lists, in this order, checks overdue, those due in the next 60 days,
    sites on a regular interval not done yet, and alarms expiring in the next 3 months, each
    with its client and site, and dates in words ("32 days overdue").
  - Filtered by client when more than one has anything on the list.
  - The device keeps the last list for when there's no signal, without the contacts' emails
    `due_list()` carries for the reminder job. Signing out removes it.
- How C4b (reminders and "no longer needed") came out:
  - `supabase/migrations/0009_due_opt_outs.sql` adds `due_opt_outs(team)`: for the team's own
    members, which of its checks a client opted out of and since when, asked of
    `reminder_opted_out()`. Nothing about who opted out. The opt-out list and the function
    stay closed to signed-in users. M.D. applies it after 0008.
  - Each check on the page has its own reminders switch. It moves at once and goes back if
    the database refuses it, saying why. A site with no check yet, and an alarm, have none.
  - A check whose client said "no longer needed" says so, with the date, and has no switch.
    That holds for a check made again at the same site, which reads "on" by itself: the
    case the bullet above warns about, tested in the SQL suite.
  - Before 0009 is applied the page works as C4 left it and marks nothing "no longer needed".
  - With no signal the switches are off. With the team's reminders off, the page says none go
    out.

#### C5. Signed-in devices (M.D.'s note)

**M.D.'s note (3 November):** Sign out ends the login on the device it's pressed on. Each
person needs to see which devices are signed in to their account and sign one out from
another: a phone or tablet that was lost, or a laptop or PC that was lost, stolen or damaged.

- A "Signed-in devices" list on the Account card in Settings, one row per login:
  - what it is, from the login's browser details, such as "Safari on iPhone" or "Edge on
    Windows"
  - when it signed in, and when it was last used
  - "This device" on the one in use, matched by the `session_id` in its login token
- Each other row has "Sign out", which asks first and names the device. There's also "Sign
  out all other devices", which is `supabase.auth.signOut({ scope: 'others' })` and needs
  no new function.
- Two new database functions, in a new migration:
  - `my_devices()` reads the caller's own rows from `auth.sessions`, which no client can
    read. It returns the id, browser details, signed-in and last-used times, and nothing
    else: no tokens and no IP address.
  - `end_device(p_session_id)` deletes one of the caller's own logins and refuses anyone
    else's. Deleting a session row deletes its refresh tokens with it (the live project's
    foreign key is `on delete cascade`, checked 3 November), so that device can't renew.
  - Both are `SECURITY DEFINER` with a fixed `search_path`, granted to `authenticated` only
    and revoked from `public` and `anon`.
- What it can't do, said on the screen and in section 6:
  - The device's current login token keeps working until it runs out, up to an hour (the
    project's token lifetime). A shorter lifetime narrows that window; making it immediate
    would mean checking the session on every request.
  - A device that never connects again keeps what it held. B3b opens the app with no signal,
    so a lost laptop that stays offline still shows the team's data that was on it.
- When the app finds its login was ended elsewhere, it goes to the sign-in screen and wipes
  its copy of the team's data (decision D12 covers unsaved work). It tells this from the Auth
  server's error code when renewing, never from the message text. A renewal that fails for
  want of a connection is still B3b's case and changes nothing.
- Done when:
  - the SQL suite shows a person can list and end only their own logins, and that signed out
    nobody can call either function
  - an app suite covers the list, both sign-outs, and a device finding it was signed out
  - a live run with two logins ends one from the other: the ended one can't renew and the
    other still can
- Decided with M.D. before building it (4 November):
  - Three commits: C5 migration 0010 with `my_devices()` and `end_device()`, and the SQL
    suite; C5b the list on the Account card and both sign-outs; C5c a device finding its
    login was ended elsewhere, and a live suite for M.D. to run with two logins.
  - D12: a device that finds its login was ended elsewhere wipes everything the team already
    has, and keeps only work that exists nowhere else, sent the next time someone signs in
    there, as Sign out's "Keep it" does.
  - Before M.D. applies 0010, the card offers only "Sign out all other devices", which needs
    no migration, and says the list comes with an update.
- How C5 (the migration) came out:
  - `supabase/migrations/0010_signed_in_devices.sql`. `my_devices()` returns the caller's own
    logins that haven't run out: id, browser details, when it signed in and when it was last
    renewed. `refreshed_at` is a timestamp in UTC on the live project (checked 4 November),
    so it's read as UTC. `end_device()` deletes one of the caller's own; someone else's, or
    one already ended, is refused the same way, so it says nothing about whether it exists.
  - Both are `SECURITY DEFINER`, run as `postgres`, which can read and delete
    `auth.sessions` on the live project (checked 4 November), while signed-in users can't.
  - The SQL suite's stand-in for Supabase gains `auth.sessions` and `auth.refresh_tokens`
    with the live column types and cascade.
- How C5b (the list) came out:
  - The Account card in Settings ends with "Signed-in devices": each login named from its
    browser details ("Safari on iPhone"), when it signed in and was last used, this device
    first and marked "This device" from the `session_id` in its own token. Only the
    database decides whose login is whose; the token is read just to mark the row.
  - Every other row has "Sign out", which asks first, naming the device and when it was
    last used. "Sign out all other devices" asks too. Both say what they can't do: the
    device keeps working until its current login runs out, up to an hour, and one that never
    connects again keeps what it holds.
  - Before 0010 is applied, the list says it comes with an update and only "Sign out all
    other devices" is offered. With no signal, nothing is offered.
- How C5c (a device finding it was signed out) came out:
  - `src/lib/renewal.js` wraps the Supabase client's fetch and notes the Auth server's
    `error_code` when it refuses a renewal, never its message. `refresh_token_not_found`
    and `session_not_found` mean the login no longer exists. A renewal with no answer notes
    nothing, so B3b's case is unchanged.
  - The login library signs out by itself after such a refusal, whether the app has just
    opened or has been open a while. When it does, and this device didn't ask to sign out,
    the app goes to the sign-in screen saying "This device was signed out from another
    device", forgets who was signed in, and wipes the device's copies of the team's data,
    keeping only work that exists nowhere else (D12). Any other refusal is a plain sign-out
    that wipes nothing, as before.
  - `tests/devices-e2e.mjs` is the live run with two logins: M.D. runs it once 0010 is
    applied.

### Phase D — Reports and landlords

#### D1. PDF builder

- Build PDFs in the browser with a library such as pdf-lib or jsPDF, with one layout per
  workflow.
- The Victorian electrical layout follows the ESV form, sections A to F plus
  certification.
- Photos are embedded at up to 1600 px on the long edge, as JPEG at about 70% quality.
- Include licence numbers and the signature, the logo on Pro, and the revision number on
  corrected reports.
- The Excel export stays.
- Decided with M.D. before building it (6 November):
  - Phase D is built on `editions-phase-d`, in the main folder.
  - Three commits: D1 the PDF builder, a layout for every workflow and "Export PDF"; D1b the
    Victorian electrical layout following the ESV form; D1c label photos in the PDF.
  - "Export PDF" goes on every workflow, AV included, beside "Export report".
- How D1 (the builder) came out:
  - `src/lib/pdfReport.js` lays out the same snapshot as the Excel export, on A4 pages with
    pdf-lib. It prints who it's from, with licence and REC numbers, the details and outcome,
    the whole-site results with each item, the issues with their notes, the equipment, each
    room, and for a check that is signed off, who signed it and the signature, drawn from its
    stored path. Every page carries the report's title, client, revision and page number.
  - The fonts are DejaVu Sans (free to embed), because the PDF's own fonts can't print "Ω",
    "—" or "·". Only the characters a report uses are embedded. They're the build's own files,
    so the offline cache keeps them (about 1.4 MB) and a PDF can be made with no signal.
  - The logo is left off once the limits are on for a team that isn't Pro (2.4), as the photo
    tag is. Until E6 every team's PDF has its logo, as its Excel report does.
  - "Export PDF" goes the way "Export report" does: a check that ends in a sign-off is signed
    first, and a second export asks whether it's a revision. Both count as revisions of the
    one report.
- How D1b (the Victorian layout) came out:
  - The Victorian electrical check's page asks for it (`pdfLayout: 'esv'`); every other
    workflow keeps the standard layout.
  - Section A gives the address, the client, the date of this check and of the previous one
    at the site, from its own visits ("None on record" if there is none). Sections B to F
    follow, as the list has them.
  - Section E ends with when the site's smoke alarms are next due: its last smoke alarm check,
    plus that check's interval ("No smoke alarm check on record" if there is none).
  - Section F prints what the electrician wrote, then each defect with its note, which on the
    form is where defects go. So there's no separate Troubleshooting part.
  - Certification names the electrician, the business, its REC number, the electrician's
    licence or registration number, the inspection date and the next check due, then the
    declared outcome, a declaration and the signature.
  - The declaration is a proposal, like the lists: "I certify that this electrical safety
    check was carried out in accordance with section 4 of AS/NZS 3019, and that the results
    are as recorded in this report." The electrician checks it with them.
- How D1c (photos) came out:
  - Making a PDF fetches the newest label photo of each of the site's items in one request,
    then each photo through a link that lasts five minutes, and puts it under its item in the
    Equipment part. Photos were made small when they were taken (C2c: 1600 px, JPEG about
    70%), so they're embedded as they are.
  - Only the label photos exist so far: nothing in the app takes a photo of a test yet.
  - With no signal or no team the PDF goes without photos, and the page says so and how to get
    them: export again once there's signal. A report is never held up for its photos, and one
    that can't be read is left out.
  - The Equipment part lists the item types the visit's own list tests, which the visit keeps
    once its whole-site step is opened. A check signed off without ever opening that step has
    no equipment, and so no photos, in its report.

#### D2. Sending

- A `deliver-report` Edge Function, modelled on `send-invite`, using the caller's own login
  token.
- Upload the PDF to `reports/<team_id>/<uuid>.pdf`, call `send_report()`, and email the
  link `#/r/<token>` through Resend.
- Refuse to send a report whose snapshot has a fail marked `unfinished`: a sent report can't
  be edited, so `[timeframe]` must not reach one.
- "Send again" calls `resend_report()`. "Withdraw" is available until the report is saved.
- Before the function emails anything, cap how many reports a team can send a day:
  `send_report()` has no limit yet, so any Free account could send unlimited email from
  Pemcora's domain to any address. (From the Phase A security review.)
- **M.D.'s note (6 November):** three commits: D2 migration 0011 with the cap and the
  `[timeframe]` rule, and its SQL checks; D2b the `deliver-report` Edge Function; D2c the
  app's "Send report", "Send again" and "Withdraw". The cap is 10 reports in any 24 hours on
  Free and 50 on Pro. The email comes from Pemcora's own address (`INVITE_FROM`), named
  "<business> via Pemcora", with replies going to the business's email.
- How D2 (migration 0011) came out:
  - `report_sends` logs every send and every "Send again". Only `send_report()` and
    `resend_report()` read or write it. Withdrawing a report doesn't take its send back, or
    sending and withdrawing would get round the cap.
  - Over the cap, both refuse with SQLSTATE `PT429` and hint `send_cap` before anything is
    recorded. The team's row is locked while a send is counted, so two sends at once can't
    both slip under.
  - The cap holds from the day 0011 is applied, whatever `enforce_limits` says: it guards
    Pemcora's email, not the plans.
  - A snapshot with a fail marked `unfinished`, in the whole-site part or any room, is
    refused with hint `unfinished`. The app checks first; this is the rule behind it.
  - 0011 replaces `send_report()` and `resend_report()` with 0007's bodies plus these
    checks. Re-running 0007 by itself puts back the versions without them, so 0011 is
    re-run after it.
- How D2b (the `deliver-report` Edge Function) came out:
  - The app calls it with `action: 'send'` (the visit, the address, the snapshot, the PDF's
    path and the report's title) or `'resend'` (the delivery). It calls `send_report()` or
    `resend_report()` with the caller's own login, so the database decides everything, and
    emails the link `#/r/<token>` through Resend. "Withdraw" emails nobody, so the app calls
    `revoke_report()` itself.
  - The email is from Pemcora's address in `INVITE_FROM`, named "<business> via Pemcora", with
    replies to the business's email in Settings, or to the person who sent it if there's none.
    It says who sent what, for which site, done when, and until when the link works, and that
    the report can be saved to a free account.
  - The business, site, date and expiry come from the row the database wrote, never the
    request. "Send again" goes to the address the report was first sent to. Only the title is
    the app's, cut to one line and escaped.
  - A refusal comes back with its code and hint: the cap as a 429 (`send_cap`), an
    unfinished note as a 400 (`unfinished`).
  - With no `RESEND_API_KEY` the report is still sent, and the link comes back
    (`emailed: false`) for the app to hand over, as with invitations. If Resend refuses, the
    report stands and counts towards the cap, and the link comes back the same way.
  - It uses the secrets `send-invite` already has: `RESEND_API_KEY`, `INVITE_FROM` and
    `INVITE_APP_URL`. M.D. deploys it with `supabase functions deploy deliver-report`, after
    0011 is applied, so no report is ever emailed without the cap.
- **M.D.'s note (6 November):** "Send report" is on every workflow, as Export PDF is, and a
  send counts as a revision the same way.
- How D2c (the app) came out:
  - A finished visit on a signed-in team has "Send report". It asks where to, with the
    client's contact email filled in, then goes the way Export PDF goes: once a report
    exists it asks whether this is a new revision or replaces the last, and the send is
    listed under Reports as that revision. A refused send records no revision.
  - The app builds the snapshot and refuses there and then if a note still says
    `[timeframe]`, naming where. Then it makes the PDF, puts it in
    `reports/<team>/<uuid>.pdf` and calls `deliver-report` with its path.
  - It needs a connection, and the device's own changes saved, since the database reads the
    finished visit. The dialog says which is missing.
  - What came of it is shown under the visit: emailed, or, with no mailer, the link to send
    by hand with "Copy link". A refusal is shown in the database's words (the daily cap).
  - Until `deliver-report` is deployed, the app records the report through `send_report()`
    directly and hands over the link, as invitations do.
  - A finished visit lists what was sent from it under "Sent": who to, when, and whether the
    link has been opened, has expired or the report was saved. "Send again" sends a new link
    to the same address. "Withdraw" asks first, and is there until the report is saved.

#### D3. Report link page `#/r/<token>`

- Show the right state from `report_preview()`: the report, "this link has expired, ask
  [electrician] for a new one", or "this report has been saved, sign in to view it".
- A `report-file` Edge Function makes a PDF link that lasts a few minutes, and only in
  the cases where `report_preview()` would show the report.
- "Save to your account": sign up or sign in with the same email, then `claim_report()`,
  then filing (pick a property or create it from the report's address).
- **M.D.'s note (9 November):** three commits, with saving in D3: D3a the page and its
  states; D3b the `report-file` function; D3c "Save to your account", which makes a landlord
  or agency account there and then for someone who has none. Only a report link opens that:
  general sign-up for landlords and agencies still opens in D4. A working link shows a
  summary and the PDF, not the whole report as a page.
- How D3a (the page) came out:
  - `#/r/<token>` opens in front of the sign-in gate, signed in or not, and from a link
    followed inside the app too. A link whose token isn't well formed asks the database
    nothing.
  - A working link shows who sent it, with their licence, REC, phone and email; the check,
    the address, the client, the date, the outcome, who signed it off and, for a revision,
    that it replaces the one before; then each issue with where it is and its note. All of it
    is what `report_preview()` returns: the business and sign-off as the database wrote them.
  - An expired link says so and names who to ask for a new one. A saved report asks them to
    sign in. Neither shows anything of the report, since the database doesn't return it.
  - With no connection the page says so, and "Try again" opens it once there is one.
  - Opening the link marks the report opened (`report_preview()`), even when it's the sender
    who opens it.
- How D3b (the `report-file` function) came out:
  - The page's "Open the PDF" asks `report-file` with the link's token and nothing else. It
    gives a link to that report's PDF lasting five minutes, and only in the cases where
    `report_preview()` shows the report: not once it's saved or filed into an account, not
    past its 90 days, and not for a report sent without a PDF. The page then has no button.
  - It takes no login: the visitor usually has none, and the app's publishable key isn't a
    JWT, so it's deployed with the platform's login check off
    (`supabase functions deploy report-file --no-verify-jwt`). The token is the key, as the
    emailed link is. It uses the platform's service-role key, which never leaves the function,
    to read that one row by token, only the four columns it decides by, and sign that one file.
  - The new tab is opened on the tap, so browsers don't block it, and can't reach back into the
    page. A refusal is shown in the function's words, and no connection says so.
  - A saved report's PDF is for its account, signed in: D3c.
  - Once deployed (9 November), every lookup was refused: on the live project the
    service-role key holds no privilege on any table in `public`, and the local test database
    grants it everything, so the suite hadn't seen it. Migration 0012 gives it exactly the five
    columns `report-file` reads on `report_deliveries`, and takes away anything else it had
    there, so it ends up the same on every project. M.D. applies it.
- **M.D.'s note (9 November):** a new property made from a report goes under its owner: an
  "Owner" field with the electrician's name for their client filled in, and an owner of that
  name already in the account reused.
- How D3c (saving) came out:
  - Under the report, and under an expired link (saving never expires), "Save this report to
    your account". Signed out, it offers "Create a free account" or "I have an account", on a
    sign-in screen that asks for the address the report was sent to and leads back to it.
  - The report is remembered on the device while a new account is confirmed: the
    confirmation email opens the app, and signed in, it goes back to the report, once. Kept a
    week at most.
  - Signed in with no landlord or agency account, the page makes one: Landlord or Property
    management, named from the address (editable). Only a report link opens that; general
    sign-up for landlords and agencies opens in D4. With one account it saves straight to it;
    with several, they choose.
  - `claim_report()` decides who may save it. Saved, it's filed under a property with the same
    address if the account has one. If not, the page asks which property: one already there,
    or a new one at the report's address under its owner, or "File it later".
  - The wrong address is told so, with a way to sign out and use the right one. Someone in the
    team that sent it is told only the recipient can save it, and offered nothing.
  - A saved report's link asks them to sign in. Signed in to its account, it opens, its PDF
    comes through the account's own access to the report folder, and if it isn't filed yet it
    asks which property. Anyone else is told it went to another account, and shown nothing.
  - "Open Pemcora" opens the account it was saved to. Its Properties and Reports pages are
    still the holding pages until D4.

#### D4. Landlord and agency side

- Sign-up for landlords and agencies: B5 built it, so this is switching `receiving` on in
  `OPEN_NOW` (`src/lib/signup.js`), and replacing `src/pages/ReceivingHolding.jsx`.
- Properties list with each property's due dates, received reports and PDFs.
- Hand-entered checks, with a certificate upload on Pro (decision D6).
- Remove a site link to stop automatic filing.
- Read deliveries through a view that leaves out the provider-side ids
  (`provider_team_id`, `provider_location_id`, `visit_id`, `sent_by`, and the sign-off's
  `signed_by` inside the snapshot).
- **M.D.'s note (9 November):** four commits: D4a migration 0013 and its SQL tests; D4b
  landlord and agency sign-up and the Reports page; D4c the Properties page; D4d hand-entered
  checks with a certificate upload on Pro, and the Due page. The landlord's Due page is the
  electricians' Due page, across their properties. A hand-entered check is a name, how often
  it's due in months, and when it was last done: Pemcora claims no legal intervals for them.
- How D4a (migration 0013) came out:
  - `report_deliveries` is read directly by the team that sent it only. The account it was
    saved to reads `received_reports()` instead: every column it needs, none of the sender's
    ids, and the snapshot without the sender's team or who signed it off. A function rather
    than the view the plan named: a view that leaves RLS behind is what Supabase's advisor
    flags, and this one has to, to read rows the landlord no longer can.
  - `site_links` holds the sender's site and team too, so it's the sender's to read as well.
    The landlord sees `files_itself` on each report, and `stop_auto_filing(report)` ends it.
    Deleting a link directly is no longer allowed.
  - The PDF stays readable by the account it was saved to: the bucket's rule asks
    `can_read_received_report()`, which says only whether the asker may read that one file.
  - A report's PDF is named `<sending team>/<name>.pdf`, and the bucket needs the name to make
    a link, so the team's id is in `file_path`. It opens nothing.
  - Re-running 0007 by itself puts back its policies, so 0013 is re-run after it.
  - The saved report on a report link (D3c) now reads through `received_reports()`.
- How D4b (sign-up and Reports) came out:
  - Landlord and Property management can be chosen at sign-up (`OPEN_NOW.receiving`).
  - The Reports page lists the account's reports from `received_reports()`, the ones not filed
    first. Each says what it is, from which business, the address, when it was done, how it went
    and which property it's filed under, and opens its PDF through the account's own access.
  - "File it" asks which property, as saving does (D3c). A new property is made in the device's
    own copy, under its owner, and saved before the report is filed under it, so the Properties
    page has it at once. With no signal the property stays on the device and the page says to
    file the report once there is. A filed report can be moved.
  - A report whose site files later reports by itself says so, with "Stop that", which asks
    first and calls `stop_auto_filing()`.
  - It needs a connection, and says so.
- How D4c (Properties) came out:
  - Each property, by address, under its owner, from the account's own records on the device:
    the list, and "Add a property" (owner, address, suburb, state, postcode), work with no
    signal. An owner of the same name is reused, and the same address under the same owner is
    refused.
  - Under each, what's due there from its `compliance_items`: overdue first, then due in the
    next 60 days, then later, each with when it was last done. Then the reports filed there,
    newest first, each opening its PDF.
  - A business whose site files its reports there by itself is named once, with "Stop that"
    (`stop_auto_filing()`, by its latest report).
  - What's due and the reports need a connection; without one the page says so and offers to
    try again, and the properties still show.
  - Editing or removing a property isn't here yet.
- **M.D.'s note (9 November):** a certificate can be a PDF as well as a photo.
- How D4d (own checks, certificates, Due) came out:
  - Under each property's Due list, "Add a check": what it is, every how many months (1 to 120),
    and when it was last done. It's the account's own `compliance_items` row (obligation
    `own:<name>`), so the database works out the next due date, and the Due page and reminders
    treat it like any other. The same name twice at a property is refused in words. The form
    says the interval is theirs to check: Pemcora claims none.
  - A check entered by hand can be done again (its next due date moves on), given a
    certificate, or removed (asking first, its certificate going with it). A check a report
    keeps has none of these: the next report moves it on.
  - A certificate is a PDF or a photo, up to 10 MB, kept in the account's own folder of the
    photo bucket (`<team>/checks/<check>/`) and opened from the check through a five-minute
    link. Replacing one removes the old file. It's Pro's once limits are on (decision D6): the
    page says so, and the bucket refuses anyway. Migration 0014 adds PDFs to what the bucket
    takes (it took only JPEG, PNG and WebP, for label photos).
  - The landlord's Due page is the electricians' Due page across their properties, the checks
    named as they are on the property, filtered by owner, with no reminder switches: reminder
    emails go to an electrician's clients, and a landlord's own list isn't emailed yet.
  - `src/pages/ReceivingHolding.jsx` is gone: Properties, Reports and Due are all built.

### Phase E — Billing and limits

#### E1. Stripe

- Start by settling the pricing decisions D1 and D2 with M.D.

> **M.D.'s note (9 November): D1 and D2 settled.**
>
> - Pro is $29 per seat a month. An add-on pack is $15 a team a month, whatever the team's
>   size. Both in Australian dollars. Pemcora isn't registered for GST, so that's the whole
>   price: no tax on Checkout or invoices, and nowhere says "GST included". The prices are
>   still made "inclusive" in Stripe, so registering later attaches a rate without changing
>   them. The ABN goes on invoices.
> - Add-ons need Pro: a Free team keeps its one starter pack, and buying another comes with
>   upgrading.
> - Landlord and agency accounts get the same Pro at the same price per seat.
> - No trial: Free already lets a team try Pemcora, and upgrading charges straight away.
> - Monthly prices only. Yearly ones can be added later as extra prices in Stripe.
> - Five commits:
>   - E1a: migration 0015 with `apply_billing()`, the one database function the webhook
>     calls, executable by the service-role key only, so the webhook needs no table grants.
>     It applies each Stripe event once and ignores one older than what it already applied.
>     SQL tests.
>   - E1b: the `stripe-webhook` Edge Function, which checks Stripe's signature.
>   - E1c: a `billing` Edge Function for Checkout and the customer portal, for owners and
>     admins only (D9), using the caller's own login. No automatic tax and no tax rate while
>     Pemcora isn't registered for GST.
>   - E1d: the app: the upgrade sheet, sign-up add-ons with their prices, coming back from
>     paying, and "Manage billing".
>   - E1e: a step-by-step Stripe setup in test mode, for M.D. to do.
- Products and prices: Pro per seat, and add-on packs.
- Stripe Checkout, and the customer portal for card updates and cancellation, set to cancel
  at the end of the period.
- The service-role key holds no table privileges on the live project (found in D3b). The
  webhook needs its own grants on the tables it writes, as 0012 gave `report-file`.
- A `stripe-webhook` Edge Function using the service-role key writes `subscriptions`
  (plan, status, seats, `current_period_end`, `cancel_at`, `past_due_since`) and add-on
  `team_packs`.
- Events: `checkout.session.completed`, `customer.subscription.created`, `.updated` and
  `.deleted`, `invoice.payment_failed` and `invoice.paid`.
- Set Stripe's retries to finish within 7 days.
- Connect the sign-up add-on choices (B5) to checkout, and show their prices. Choices made
  before this are in `teams.addons_wanted`.
- Connect the upgrade sheet (B4): `startUpgrade()` in `src/lib/entitlements.js` goes to
  checkout, for Pro, extra seats or a pack, and coming back having paid calls `afterUpgrade()`.
- `docs/editions/stripe.md` explains the whole flow for M.D., and is kept up to date through E1.
- How E1a (migration 0015) came out:
  - `apply_billing()` is the only way billing reaches the database. Only the service-role key
    can run it, and it needs no table privileges, so the webhook needs no grants (instead of
    the grants this step first planned).
  - It takes what the webhook reads from Stripe for one event: the event's id, type and time,
    the team, the customer and subscription ids, Stripe's status, the Pro seats, the period
    end, `cancel_at`, when the failed payment was, and the add-on packs. The webhook reads the
    subscription fresh from Stripe for every event, so each call carries the whole picture.
  - Each event applies once: `stripe_events` keeps every id. One older than the last applied
    to that team is ignored; one from the same second still applies. The team's plan row is
    locked first, so two at once queue.
  - One subscription per team: another subscription's event changes nothing and is kept for
    M.D. to refund. When the team's subscription ends it's cleared, and the next one is taken
    up.
  - Stripe's `active`, `trialing` and `past_due` are live; anything else is Free. Pro needs
    seats too: a subscription without Pro seats is Free, since add-ons need Pro (D2) and empty
    seats would mean unlimited.
  - Past due starts from the failed payment's time (or the event's); `track_past_due()` keeps
    it from moving later, and a payment clears it.
  - A comped team's plan is never changed. It can hold a paid add-on, and its comped pack
    stays comped. Whether E1c offers it one is a question for M.D. (`stripe.md`).
  - E2 came with it: a dropped add-on, or an ended subscription, removes the add-on rows and
    adds a `packs_removed` notice (reason `addon_cancelled` or `subscription_ended`). Starter
    and comped packs, members, photos and visits are never touched. A landlord's Pro holds no
    packs. E2's notice still needs E5 to be shown and emailed.
  - Known: between day 7 of a declined card and Stripe ending the subscription, the team is
    Free but keeps its add-on packs. With retries finishing within 7 days that's hours.
- How E1b (`stripe-webhook`) came out:
  - It checks Stripe's signature over the body exactly as received, with
    `STRIPE_WEBHOOK_SECRET`, before reading anything: HMAC-SHA256 over `<time>.<body>`, any
    one of the header's `v1` signatures matching (a secret being rolled), and the time within
    5 minutes either way. Anything else is answered 400 and nothing is read or written. Web
    Crypto only, no Stripe library.
  - It listens to the six events in `stripe.md`. Any other, or one about no subscription (a
    one-off payment), is answered 200 and left alone.
  - For the rest it reads the subscription fresh from Stripe with `STRIPE_SECRET_KEY`, and
    calls `apply_billing()` with the service-role key: the team from the subscription's
    `team_id` metadata (or the Checkout's, for a subscription that doesn't carry it yet),
    Stripe's own status, the Pro seats (`pro_seat_monthly`'s quantity) and add-on packs
    (`pack_<id>_monthly`), the period end, the cancel date (its own, or the period end when
    set to cancel then), and for a declined payment, when it was declined. Both of Stripe's
    API shapes are read (an invoice's subscription and the period end moved in 2025);
    `STRIPE_API_VERSION`, if set, pins one.
  - Every outcome `apply_billing()` keeps (`applied`, `duplicate`, `older`,
    `other_subscription`, `unknown_team`) answers 200, so Stripe stops sending it; the ones
    that need a person, and a pack it doesn't know, are logged as warnings. Stripe
    unreachable, Stripe refusing the read, or the database refusing answers 500, and Stripe
    sends the event again.
  - Deployed with `--no-verify-jwt`, since Stripe sends no Supabase login: the signature is
    the check. Not deployed yet.
- How E1c (`billing`) came out:
  - Three actions, each as the person calling, with their own login: `prices` (anyone signed
    in, since sign-up shows them before there's a team), `checkout` and `portal` (owners and
    admins of the team, as `is_team_admin()` says; D9). It never uses the service-role key and
    writes nothing to the database: the webhook does that from Stripe's events.
  - `prices`: Pro and each pack, read from Stripe by lookup key, so a price is written in one
    place. Inactive prices aren't on sale.
  - `checkout` follows D1 and D2: Pro per seat (1 to 200), a pack per team, and packs only
    together with Pro. A comped team (Pro for free) buys packs alone, under its own customer.
    A landlord or agency buys Pro and no packs. A pack the team holds, by any source, isn't
    sold again. Checkout carries the team's id on the session and on the subscription it makes,
    the team's Stripe customer when it has one (else the payer's email), and no tax: Pemcora
    isn't registered for GST. It sends people back to `INVITE_APP_URL` with `?billing=done` or
    `?billing=cancelled`, for E1d.
  - A team already on a live subscription doesn't start a second one: a pack is added to it,
    charged pro rata on the next invoice (Stripe's default), and the same pack twice within a
    minute is added once. Seats change in the portal.
  - `portal`: Stripe's customer portal for the team's customer; a team that hasn't paid yet is
    told there's nothing to manage.
  - Refusals come back with a code the app can tell apart (`not_admin`, `packs_need_pro`,
    `use_portal`, `already_held`, …). Stripe's own error message stays in the log; the person
    sees plain words.
  - M.D.'s questions 2 and 3 in `stripe.md` were built as suggested: a comped team can buy a
    pack, and a pack added mid-month is charged on the next invoice. Either is a small change.
  - Deployed with `supabase functions deploy billing` (the login check stays on). Not deployed
    yet.
- How E1d (the app) came out:
  - `startUpgrade(intent)` asks the billing function for what the sheet or card is for: Pro
    (as many seats as the team has people, or the number chosen), a pack (on Free with Pro's
    seats, since packs need Pro; on Pro by itself), or seats and managing (the portal). Checkout
    and the portal are Stripe's pages, and the browser goes there. A pack added to a live
    subscription is waited for until the plan shows it, then said. A team already on Pro is
    sent to the portal; billing not set up says "not yet"; any other refusal is said in its own
    words. A full team being moved into is upgraded as itself, not the team the app is in.
  - The upgrade sheet's button does that, for the sheet's own reason (Pro, the missing pack, or
    seats), and says "Opening…" while it goes.
  - Coming back: `?billing=done` waits for the webhook (up to about 18 seconds) and then runs
    `afterUpgrade()`, saving what the plan had held back and saying "You're on Pro."; if Stripe
    hasn't told us yet, it says the payment is being confirmed. `?billing=cancelled` says
    nothing was charged. The word comes off the address, so a reload doesn't repeat it.
  - Settings has a "Plan and billing" card for owners and admins: the plan, Upgrade to Pro with
    the number of seats and its monthly total, Manage billing on Pro, and the packs the team
    can add, each with its price and, if it was picked at sign-up (`teams.addons_wanted`), a
    line saying so. Prices come from Stripe through the billing function; until it's deployed
    the card says paying for Pro isn't open yet.
  - Sign-up and a new team on the Teams page show each add-on's price. Picking one says add-ons
    come with Pro and go to Checkout once the team is made, then does: one seat and the add-ons,
    for the new team. If billing isn't set up, or says no, the team starts with its starter
    pack, the pick is kept in `addons_wanted`, and Settings offers it again.
  - No GST wording anywhere: Pemcora isn't registered.
- How E1e (the Stripe setup) came out:
  - `scripts/stripe-setup.mjs` makes the products and prices instead of M.D. typing them: Pro
    and every pack but core, read from the pack registry, AUD, monthly, tax-inclusive, under
    the lookup keys the functions use. It makes only what's missing and never changes or
    archives a price that's there; a wrong one is reported, to fix by hand. A new pack gets its
    price by running it again.
  - `--check` makes nothing and checks what the dashboard settings expose through Stripe's API:
    account in Australia and AUD, the customer portal (card, invoices, cancel at the end of the
    period, seats on Pro only, no plan switching) and the webhook endpoint with its six events.
    Retries can't be read through the API, so it reminds M.D. to check them by eye.
  - It asks for the key without showing it (or reads `STRIPE_SECRET_KEY`), writes it nowhere,
    and refuses a live key unless run with `--live`.
  - `stripe.md` has the click-by-click steps (account and ABN, the key, the script, portal,
    retries, webhook endpoint as a snapshot destination, the Supabase secrets, 0015, deploying
    both functions, the check), the tests to run with test cards and a simulated month, and the
    live steps for E6 with a restricted key. Until Phase E is merged, testing runs from this
    branch on M.D.'s computer, since Checkout returns to the live site.
  - Nothing run against Stripe yet: M.D. does the steps.

#### E2. Downgrade (M.D.'s note in 2.6)

When a subscription ends or an add-on is cancelled, the webhook removes the add-on
`team_packs` rows and adds a notice. It doesn't touch members, photos, visits or the
starter pack. Built into `apply_billing()` with E1a (0015).

#### E3. Cancellation (M.D.'s note in 2.6)

- Cancellation only at the end of the paid period.
- Banner: "Pro ends on [date]. Finish these open visits before then:" with the list. Built
  in B4.
- Admin emails 7 days and 1 day before.
- Settled with M.D. (10 November): the reminders are notices, emailed by E5's
  `notify-admins` like every other notice, so there's one email function. In two parts:
  E3a the migration, E3b the hourly schedule, the docs and a check of the banner.
- How E3a (migration 0016) came out:
  - `queue_billing_notices()` adds a `pro_ending` notice for a team whose Pro ends within
    7 days (stage `week`) and again within the last 24 hours (stage `day`), with the end
    date in it. A team cancelling with three days left gets the week one at once; with
    hours left, only the day one.
  - Only teams that are Pro now and will stop: not comped, not past 7 days of a declined
    card, not already ended. Landlord accounts too.
  - Each once: `team_notices` gains a `once_key`, unique per team (other notices leave it
    empty, as before). The key holds the stage and the end date, so running it again, or
    two runs at once, adds nothing, and cancelling again for another date gets its own.
  - It runs as its owner, the role the cron job runs as, so no `SECURITY DEFINER`; nobody
    else can run it, the service-role key included. E4 adds the declined-card reminders
    to it.
  - The email itself, with the open visits as they are when it goes, comes with E5.
- How E3b (the schedule) came out:
  - 0016 (still unapplied, so changed rather than a new file) switches on Supabase Cron
    (`pg_cron`) if it isn't, as Supabase's guide does, and schedules
    `pemcora-billing-notices` at 7 minutes past every hour. `cron.schedule()` replaces a job
    of the same name, so re-running leaves one.
  - A second job, `pemcora-cron-history-cleanup`, keeps 30 days of pg_cron's run history,
    which it otherwise never clears. Phase F's daily reminders will share it.
  - The jobs run as the role that applied the file, which owns the function, so they may
    run it when nobody else may.
  - On a Postgres without pg_cron (the local test database) the file still applies and says
    nothing is scheduled; its check's `scheduled` column says so too. The SQL suite tests the
    scheduling against a stand-in `cron` schema with pg_cron's `schedule()` and `job`.
  - The banner needed nothing new: B4's browser tests already cover "Pro ends on [date]",
    the open visits listed, each going to its visit, and a finished one leaving the list
    (re-run for E3b, all passing).
  - `stripe.md` setup step 8 now applies 0016 after 0015, with where to see the jobs.

#### E4. Declined card (M.D.'s note in 2.6)

- Banner with the 7-day deadline and a link to update the card. B4 built the banner, and
  everyone in the team sees it. This adds the link, for owners and admins.
- Admin emails on days 0, 3 and 6.
- On day 7 the database treats the team as Free (A1 item 3).
- Settled with M.D. (10 November): two parts, E4a the notices and E4b the link. Day 0 goes
  within the hour, from the same hourly job as E3's, not from the webhook.
- How E4a came out (in 0016, still unapplied):
  - `queue_billing_notices()` adds a `payment_failed` notice on day 0, day 3 and day 6 from
    the first failed payment, with when it failed and the deadline (7 days on). Only the
    latest stage reached is sent, so a team found on day 4 gets day 3 only.
  - Only while the team is past due and still Pro (within its 7 days, not ended), not comped,
    and the failure isn't ahead of the clock. Landlord accounts too.
  - Each once, by `once_key` as in E3, and also when the failure time moves: the subscription
    event can arrive before the invoice event, and `track_past_due()` then moves the time a
    few seconds earlier, which would be a new key. A notice of the same stage for a failure
    within 24 hours counts as sent. So declined, paid and declined again the same day sends
    no second day 0; the banner still shows it.
  - Paid clears the failure time, so the rest stop. Declined again later starts from day 0.
  - E5 emails them, as E3's.
- How E4b (the banner's link) came out:
  - On a declined card the banner (B4) gains "Update the card" for owners and admins (D9),
    the same as "Manage billing": it opens Stripe's customer portal for the team, where the
    card is changed. The billing function checks the person is an owner or admin too.
  - Everyone else sees the banner and "An owner or admin of the team can update it."
  - Billing not set up says "Updating the card isn't open yet."; any other refusal is said in
    its own words; either way the person stays in the app and can try again.
  - Browser tests in `tests/billing-app.mjs` (a member, an owner and an admin; not set up; a
    refusal; no banner when paying normally or past the deadline).

#### E5. Notices (M.D.'s note in 2.7)

- The Teams page shows `team_notices`.
- A `notify-admins` Edge Function, triggered by a database webhook when a notice is added,
  emails the team's owners and admins.
- Settled with M.D. (10 November), in place of the database webhook: Supabase Cron calls
  `notify-admins` every 5 minutes, and it emails every notice not emailed yet. A webhook
  fires once, so a failed email would be lost; the sweep tries again. Notices already in the
  database when it's switched on aren't emailed. Three parts: E5a the migration, E5b the
  function and its emails, E5c the Teams page and the setup steps.
- How E5a (migration 0017) came out:
  - `team_notices` gains `email_status` (`pending`, `sent`, `skipped`, `gave_up`), the tries,
    when it was emailed and the last error. The column is first added as `skipped`, so the
    notices already there are skipped; every notice after is `pending`. Re-running skips
    nothing more.
  - `claim_notice_emails()` gives `notify-admins` up to 25 pending notices, oldest first,
    holding each for 10 minutes so two runs never take the same one (`skip locked`, so
    neither waits). Each comes with its team, the owners' and admins' confirmed email
    addresses (not members', not unconfirmed ones), and for `pro_ending` the open visits as
    they are now: client, address, suburb, the check and when it started.
  - `finish_notice_email()` records `sent`, `no_recipients` (kept as skipped) or `failed`:
    tried again after 15 minutes a try, given up after the 5th, keeping the reason. A notice
    already finished doesn't change. A run that dies is picked up once its 10 minutes pass.
  - Both are `SECURITY DEFINER` and the service-role key's alone, since it holds no table
    privilege on the live project.
  - The cron job `pemcora-notify-admins` posts to the function every 5 minutes with pg_net,
    sending a shared secret it reads from Supabase Vault (`notify_admins_secret`, made at
    random by the migration, once). The function will get the same secret as
    `NOTIFY_ADMINS_SECRET` and be deployed with `--no-verify-jwt`.
  - Without pg_cron, pg_net or Vault (the local test database) the file applies and says
    nothing is scheduled; the SQL suite tests the job against stand-ins.
- How E5b (`notify-admins`) came out:
  - `supabase/functions/notify-admins`: `message.js` says what each kind of notice means
    (Pro ending with the open visits, a declined card with its deadline and a last reminder on
    day 6, add-ons removed and why, an invitation cancelled for want of seats naming the person,
    a client turning off reminders, and a plain "there's a notice" for any kind added later),
    each with a link into the app and why the email came. Dates are Sydney's. Anything typed is
    one line and escaped. The helpers are deliver-report's; the pack names are copied (the
    function can't read `src/`) and the tests hold them to the registry.
  - `index.ts` turns away any call without the cron job's secret (compared in constant time)
    before reading anything. With no `RESEND_API_KEY` it takes nothing, so notices wait rather
    than use up their tries. Each run takes 25 with the service-role key, sends one email per
    notice to its owners and admins (at most 50) through Resend with `notice-<id>` as the
    idempotency key, so a notice taken again after a run died isn't sent twice, and records
    how each went.
  - Secrets: `NOTIFY_ADMINS_SECRET` (Vault's `notify_admins_secret`), and the ones
    send-invite already has: `RESEND_API_KEY`, `INVITE_FROM`, `INVITE_APP_URL`. Deployed with
    `--no-verify-jwt`. Not deployed yet; E5c writes the setup steps.
  - `tests/notify-admins.mjs`, 45 checks; 19 breaks caught.
- How E5c (the Teams page) came out:
  - A "Notices" section at the top of the Teams page lists the notices not dismissed, newest
    first, up to 50, for every team the person owns or runs (the database shows owners and
    admins their teams' notices only). Each says what happened in one line
    (`src/lib/notices.js`), when, which team when there are several, and links to where it's
    dealt with (Plan and billing, Checks due) on the team being worked in only, since those
    pages open that team.
  - Dismiss sets `read_at`, the one column owners and admins may change; refused, the notice
    comes back and the page says why. No notices, or none to be had, shows nothing.
  - `stripe.md` setup: step 8 applies 0017 after 0016; step 9 copies Vault's secret into
    `NOTIFY_ADMINS_SECRET` and deploys `notify-admins` with `--no-verify-jwt`, then a test
    notice to see an email arrive.
  - `tests/notices.mjs`, 21 checks.

#### E6. Go live

- Prices are final, and the webhook has been tested end to end in Stripe's test mode.
- M.D. has deployed `send-invite` as changed in B4, so a full team gets the upgrade sheet.
- Retire `create_team()` and the AV fallback in `provision_team()`, in a new migration. The
  app stopped calling it at B5. Point the test suites that still use it at
  `create_organisation()` first.
- Test that a Free team can't get a new report out of a past visit (M.D., 9 Nov). A visit's
  site can't be moved (`gate_visit_identity`), but the site's own address and name can still
  be edited. Try, on a Free team with its allowance used: rename the site, reopen last
  month's visit, change the answers and export or send. If that gives what passes for a new
  inspection, close it before the limits go on, by keeping the site as it was when the visit
  started on the report, or by limiting reopening on Free. Ask M.D. which. Exporting stays
  unlimited: it makes a revision of a counted visit, and a PDF can be emailed by hand anyway.
- With M.D.'s go-ahead: `update public.app_settings set enforce_limits = true;`
- How retiring `create_team()` came out (migration 0018):
  - `create_organisation()` makes the team itself, with exactly the rows `create_team()` made
    (owner, preferences, settings, the three template rows), then the account type and starter
    as before. `provision_team()` still gives every new team its Free plan row, and no pack.
  - `create_team()` is kept as a shell that only refuses, with every grant taken away, rather
    than dropped: 0008 revokes and grants it by name (and couldn't re-run without it), and
    re-running 0006 would otherwise make it afresh with Supabase's default grants, signed-out
    callers included. Re-running 0006 or 0008 brings the old behaviour back; run 0018 after.
  - `tests/rls.mjs` and `tests/offline-e2e.mjs` (M.D.'s live runs) and the SQL suite now make
    their teams with `create_organisation()`. Not applied yet: `stripe.md` setup step 8.
- What the re-use test found (10 November, local database, limits on): a Free team with its
  inspection used is refused a new visit, but can rename a site, reopen last month's visit
  there, finish it and send it: the report goes out for the new address, dated as the old
  visit, and nothing is counted. Reopening isn't needed: sending or exporting the finished
  visit after a rename does the same, since a report takes the site as it is now. So limiting
  reopening on Free wouldn't close it by itself.
- M.D. chose (11 November): keep the site on the visit, on every plan. How it came out
  (migration 0019):
  - `visits.site` holds the address, suburb, city, state and postcode, copied by the database
    when the visit starts, whatever the app sends. Every visit already there gets its site as
    it is now, once.
  - A visit follows edits to its site while it has never been finished, and for 7 days after
    (the dates' window) until a report for it is sent or exported. After that it's fixed, so
    reopening an old visit keeps its old address. Nobody signed in can change it directly.
  - A sent report copies the visit's site (a trigger on `report_deliveries`, so `send_report()`
    isn't copied again). The app reads `site` and the visit page's reports (spreadsheet, PDF,
    sent) use it (`src/lib/visitSite.js`); local mode and a visit not yet synced use the site
    as it is.
  - The client's name isn't kept: a renamed client is still the same property.
  - SQL suite: the re-use test now fails as it should (old address, old date), plus the typo
    window and its limits. `tests/visit-site.mjs`, 9 checks.

##### The pre-E6 security review (11 November)

A separate `max` review of everything on `editions-phase-e` up to 2ba8ffa (0.1), read-only,
its probes run on the local test database only. Nobody can make a team Pro by themselves,
reach another team's data, forge a Stripe event or call `notify-admins` without its secret.
The holes are in how much is paid for:

| # | Severity | In one line | Fixed in |
|---|---|---|---|
| H1 | High | seats lowered in Stripe's portal after people joined: many people on Pro for one seat's price | E6d, E6e, E6f |
| M1 | Medium | add-on packs granted before they're paid for, even to a team the database treats as Free | E6c, E6d |
| L1 | Low | a report sent at the same moment as a site rename: two addresses from one counted visit | E6c |
| L2 | Low | a stale read of the same second, applied after the subscription ended, brings Pro back | E6c |
| L3 | Low | the webhook trusts Checkout's `client_reference_id`, which a Payment Link lets anyone set | E6d |
| L4 | Low | any signed-in account can make `billing` call Stripe without limit | E6d |
| D11 | decision | one person can run any number of Free teams | E6g, E6h |
| S1 | hardening | a subscription paused in Stripe stays Pro | E6c, E6d |
| S2 | minor | `_site_of()` still callable by the service-role key | E6c |

M.D. decided each (11 November): the notes in 2.3 (D11), 2.6 (additions at once, paused),
2.7 (observers) and 2.1 (Custom List on Pro). L1–L4 and S2 as the review recommended. The
review and its probe scripts are in the session notes, outside the repo.

Order: retiring `create_team()` (0018) was E6a and the visit's site (0019) E6b; the fixes
follow as E6c–E6h, one commit each. 0015–0019 aren't applied yet, so the billing fixes
change them in place. Observers
rewrite live policies from 0001 and 0007, so they're a new migration, 0020; D11 and the
Custom List gate are 0021. `enforce_limits` stays `false` until E6i is done and M.D. has
run the test-mode checks again.

##### E6c. Billing fixes in the database (0015, 0019)

- M1: in `apply_billing()`, add-ons follow Pro: they're kept only while the team is
  provider, live, and comped or `team_is_pro()`. The first event after day 7 of a declined
  card removes them, with the `packs_removed` notice; that also closes E1a's "known" gap.
- L2: `stripe_events` keeps the status each event applied. An event about a subscription
  already applied as `canceled` or `incomplete_expired` is recorded as `older` and changes
  nothing.
- S1: `subscriptions.paused_until`. `apply_billing()` takes whether the subscription is
  paused; the first paused event sets it to that period's end and it never moves later;
  resuming clears it. `team_is_pro()` (replaced in 0015) ends Pro at it. E3's hourly job
  treats it as an end date (`pro_ending` notices).
- L1: `delivery_visit_site()` and `sync_visit_sites()` lock the visit rows (`for no key
  update`) before reading or changing `site`, so a send and a rename at the same moment
  queue. Tested with two connections, both orders, as F7/F8.
- S2: `_site_of()` revoked from `service_role` too.
- SQL tests for each, and the review's probes P1–P4 turned into tests that now fail to
  break in.
- How E6c came out (0015, 0016 and 0019 changed in place, still unapplied):
  - M1: `apply_billing()` keeps add-ons only while the team is a provider, the subscription
    is live, and the team is comped or `team_is_pro()`. Past day 7 of a declined card an
    event removes them (notice reason `subscription_ended`, which the app and email already
    word as "Pro ended") and adds none; paid again, they come back. Beyond the plan,
    `gate_visit_pack()` (replaced in 0015) also refuses a visit under an add-on once the team
    isn't Pro, so nothing waits for Stripe's next event. A comped team is Pro, so its paid
    add-ons work as before.
  - L2: `stripe_events.status` keeps each event's Stripe status. An event about a
    subscription already applied as `canceled` or `incomplete_expired` is `older`. `unpaid`
    isn't final: paid afterwards, the team is Pro again.
  - S1: `subscriptions.paused_until`, and `apply_billing()` takes `p_paused` (the old shape
    of the function is dropped, so there's one). Stripe's `paused` counts as live and is kept
    as `active`, since the plan row's statuses are 0006's. No period end known means it ends
    at once. `team_is_pro()` (replaced in 0015) ends Pro at it, and the hourly job's
    `pro_ending` notices use the earlier of `cancel_at` and `paused_until`. The webhook
    passing `p_paused` is E6d; the app's Paused banner is E6f.
  - L1: both triggers lock the visit row `for no key update`; the rename takes its site's
    visits in id order. A send already locks the team row (0011), so a team's other writes
    wait for a send either way; the visit lock adds nothing to that.
  - S2: `_site_of()` revoked from `service_role`; 0019's check gains `lookup_closed`, 0015's
    `one_shape` and `paused_ends_pro` (`stripe.md` step 8).
  - Not done: the review's optional end of Pro a few days after `current_period_end` without
    an event. A lost renewal webhook would make a paying team Free, which is worse than the
    gap it closes; Stripe retries a webhook for 3 days.
  - SQL suite 697 (36 new), including both orders of a send racing a rename on two
    connections. Each fix broken on purpose in turn: 16 breaks, all caught (one needed a
    new test: a pause with no period end known).

##### E6d. The webhook, `billing` and the Stripe setup

- L3: `billingArgs()` takes the team only from `metadata.team_id` (subscription, then
  session), never `client_reference_id`.
- S1: the webhook passes whether the subscription is paused (`pause_collection` set, or
  status `paused`).
- M1: adding a pack uses `proration_behavior=always_invoice` and
  `payment_behavior=error_if_incomplete`, so it's charged at once and a declined card adds
  nothing. `decide()` refuses `add` unless the team is Pro now and not past due.
- H1: a new `seats` action (owners and admins) changes the Pro quantity: an increase is
  charged at once as above; a decrease is refused below the people holding seats (the
  owner unseats people first, E6f). The portal's "Update quantities" is turned off.
- L4: `prices` is kept in memory for 5 minutes; Checkout and `seats` are capped per team per
  minute.
- `stripe-setup --check` requires "Update quantities" off and pausing off in the portal.
  `stripe.md` step 4 and the tests change to match (seats from Settings, a pack charged at
  once, a declined card when adding, a pause made in the dashboard).
- Node tests in `tests/stripe-webhook.mjs`, `tests/billing.mjs` and `tests/stripe-setup.mjs`.
- How E6d came out (nothing deployed or run against Stripe):
  - `stripe-webhook`: `teamIdOf()` reads only `metadata.team_id`; `isPaused()` (a
    `pause_collection`, or Stripe's `paused`) goes to `apply_billing()` as `p_paused`, so the
    arguments match 0015's one shape exactly (tested).
  - `billing` asks `team_entitlements()` whether the team is Pro, and reads `status` and
    `paused_until`. A pack added to a live subscription is refused while overdue (`past_due`),
    paused (`paused`) or not Pro (`not_pro`); otherwise it's charged at once
    (`always_invoice`, `error_if_incomplete`). A declined card answers 402 `card_declined`, in
    plain words, with nothing added.
  - The `seats` action reads the Pro item fresh from Stripe and changes its quantity. More:
    charged at once, refused while overdue, paused or not Pro. Fewer: refused below members
    plus open invitations (`seats_in_use`) until E6e counts seat-holders instead; credited on
    the next invoice, allowed while overdue since it only lowers the bill. Same number,
    comped, no subscription or no Pro item: refused by name. A double tap within the minute
    changes it once.
  - Checkout with seats for a team already paying now answers `use_seats` rather than
    `use_portal`. The app still sends "seats" to the portal until E6f wires the new action.
  - L4: `limits.js`. The price list is kept 5 minutes (a refusal isn't kept), and Checkout
    uses the same list. Calls are capped at 10 a minute per team, counted only after the
    owner-or-admin check so an outsider can't use up a team's calls, and 30 a minute per login.
    Each running copy of the function counts on its own.
  - `stripe-setup --check` now requires the portal's Update quantities and Pause off.
    `stripe.md`: step 4, how seats and additions work, statuses, tests 2, 3, 8 and 9, known
    limits, and question 3 answered.
  - Tests: webhook 58 (7 new), billing 94 (43 new), stripe-setup 38 (4 new). 30 breaks made
    on purpose, all caught (one needed a new test: the team cap counted before the admin
    check).

##### E6e. Observers in the database (0020)

- `team_members.has_seat` and `seated_at`. Every member there now gets a seat, once.
- `is_team_worker(team)`: a member holding a seat, among the first N of the team's
  seat-holders (owners first, then by `seated_at`), N being `team_seat_limit()`. So when
  seats drop, the most recently seated lose field work at once, with no gap; flags are then
  made to match (by `apply_billing()` on an event, and by the hourly job when Pro ends by
  time) and the owners and admins get a `seats_reduced` notice.
- Policies: every table under field data (clients, locations, floors, rooms, visits,
  visit_rooms, assets, attachments, compliance_items, visit_exports) splits into a read
  policy on `is_team_member()` and write policies on `is_team_worker()`. The storage upload
  policies and the writing functions (sending, resending and withdrawing reports, signing
  off, and the rest that write field data) ask for a seat too. Team management keeps the
  role.
- Seat gates (`gate_team_seats`, `gate_team_invites`, `claim_seat`, `move_member`) count
  seat-holders. On Pro, a full team takes the person in as an observer with a
  `joined_as_observer` notice naming them; on Free it's refused as today. Invitations gain
  a `seat` flag; observer invitations are Pro only.
- `set_member_seat(team, user, bool)`: the owner gives or takes a seat. Giving one is
  refused when the seats are full. On Free the owner may give the one seat away (D13).
- SQL tests: an observer can read and can't write anything, by table and by function; the
  seat races; a seat drop by event and by time; existing teams unchanged.
- How E6e came out (migration 0020, not applied):
  - `team_members.has_seat` (every member there keeps one) and `seated_at`;
    `team_invites.seat`. Members can't insert or update `team_members` (said again).
  - `is_team_worker()`: a seat, and with limits on, within the plan's seats counted owners
    first, then by `seated_at`. With limits off it's the seat alone, so today's teams are as
    they were. `my_seat(team)` gives the app the caller's place.
  - Two locks on field data, rather than splitting each table's policy: restrictive insert,
    update and delete policies on the ten tables (each table's own policy and parent check
    stay as they are), and a trigger on each, which also covers `send_report()` and the other
    functions that write as their owner. The trigger asks only the team's own signed-in
    members, and only of the statement they made (not a row changed by another trigger or a
    cascade, so an owner without a seat can still delete the team). An observer's insert is
    refused with `PT403`, hint `observer`, in words; an update or delete matches no rows.
    Sending, resending and withdrawing go through a trigger on `report_deliveries` (not on
    opening a link or saving it, which readers may do); a landlord removing a link, on
    `site_links`. Photos and report PDFs: restrictive policies on `storage.objects`.
  - Seats: `gate_team_seats()` counts seat-holders, keeps `seated_at`, and refuses a seat given
    beyond the plan. Joining a full Pro team makes the person an observer with a
    `joined_as_observer` notice (the 2.7 note); `claim_seat()` lets them in on Pro, and on Free
    refuses and cancels as before, an observer invitation on a team now Free included.
    `create_invite()` gains `p_seat` (two- and three-argument calls unchanged); a seat
    invitation counts against the seats, an observer one needs Pro. `accept_invite()` and
    `join_team()` also return `seat`; the confirm-email path joins with the invitation's seat.
  - `set_member_seat(team, user, seat)`, the owner's alone.
  - Moving someone to another team (`move_member()`) resets their seat as it does their
    role: they go for a seat there as anyone joining does (an observer on a full Pro team,
    refused on a full Free one).
  - `fit_team_seats()`: after any change to a plan row (a trigger on `subscriptions`), and
    hourly (`pemcora-fit-seats`, `fit_all_seats()`, for ends by the clock), the seat-holders
    past the plan's seats, latest seated first, become observers, with a `seats_reduced`
    notice listing them.
  - `team_members_list()` gains `has_seat`.
  - Seat races (section M of the SQL suite) now expect an observer on Pro and the old
    refusal on Free. `billing`'s `seats` action counts seat-holders and seat invitations.
  - `stripe.md` step 8 applies 0020 (sub-steps 13 and 14).
  - SQL suite 757 (61 new, and section M rewritten); billing 96. 30 breaks made on purpose:
    28 caught, two after new tests (an observer invitation used to sign up; a move between
    teams). Two can't be shown by any test and are kept as a margin: the trigger skipping
    rows changed by a cascade (a team's members go before its rows do), and refusing an
    observer joining a Free team in the seat gate (the joining functions refuse first).
  - Not in the database: an observer can still make a PDF or spreadsheet in the browser from
    what they can read (section 6). The app's read-only mode is E6f.

##### E6f. Observers in the app

- Observers get a read-only mode: no Start, edit, Export or Send, and a line saying they're
  an observer until a seat is given to them. Their unsent local changes stay on the device,
  marked "Not saved", as for a refused visit (2.2).
- Teams page: each member shows Seat or Observer; the owner gives or takes seats; inviting
  asks seat or observer.
- Settings → Plan and billing: change the number of seats through `billing`'s `seats`
  action. Lowering it asks the owner to pick who loses a seat first.
- New notices (`joined_as_observer`, `seats_reduced`) on the Teams page and in
  `notify-admins`' emails; a Paused banner (S1).
- Browser tests for each, and the Node tests for the new emails.
- In two parts: E6f-a the read-only mode, E6f-b the seats on the Teams and Settings pages,
  the notices and emails, and the Paused banner.
- How E6f-a came out:
  - 0020 (still unapplied) replaces `team_entitlements()` with four more fields:
    `has_seat`, `worker` (as `is_team_worker()` says), `seats_held`, and `paused_until`.
    `api.getEntitlements()` reads them; a database without them means a seat and able to
    work, as everyone was.
  - `canWork(e)` and `useCanWork()`: false only when the database says so. An observer sees
    "You're an observer in this team: you can see its work, but not change it. Ask the owner
    for a seat." above every page.
  - The menu drops New Client and Edit Client; reached by address they show the same line.
    Home doesn't offer "Add a client".
  - A visit's page: nothing to start or add; an open visit shows its progress and "View
    progress", with no Finish, Export, Send, Reopen or technician box. Rooms and the
    whole-site step open read-only, saying why. Equipment is listed, not editable. Report
    records can't be deleted (that's a write too).
  - A refusal with `PT403`, hint `observer`, is its own kind (`saveErrors.js`): a visit an
    observer's device started anyway is kept "Not saved", saying it saves once the owner
    gives a seat, and is tried again on each load; never the upgrade sheet.
  - Not done: the landlord pages (Properties, Own checks) offer their forms as before, and
    the database refuses with the observer's words. `OwnChecks.jsx` has another session's
    change in progress, so it's left alone.
  - `tests/observers.mjs` (in `npm test`), 42 checks; the stand-in database refuses an
    observer's start.
- How E6f-b came out:
  - 0020 (still unapplied) replaces `all_members_overview()` with each member's `has_seat`.
  - Teams page: the Accounts table has a Seat column (Seat or Observer); the owner gives or
    takes a seat on each row, their own included (D13); an admin sees it and changes
    nothing. A seat refused for want of one gets the sheet, which now offers "Add a seat":
    one more than the plan has, through `billing`'s `seats` action, not the portal.
  - Inviting asks "With a seat" or "As an observer"; an observer invitation says so in the
    list. `sendInvite()` and `send-invite` pass `seat: false` only for an observer, so a
    database or function without it is asked as before. `send-invite` needs deploying again
    (`stripe.md` step 9).
  - Settings → Plan and billing: "Seats: N of M held", the number to change, its monthly
    price. More goes to `billing`'s `seats` action and the banner says when it shows.
    Fewer than the people holding seats asks the owner to tick exactly that many to become
    observers, takes their seats, then lowers the number; an admin is told the owner takes
    seats away first. A comped team (unlimited) has nothing to change. Manage billing no
    longer mentions seats.
  - `startUpgrade({ kind: 'seats', seats })` changes them and waits for the plan; with no
    number it says where to choose one.
  - The notices `joined_as_observer` and `seats_reduced`, on the Teams page (linking to it)
    and in `notify-admins`' emails.
  - A pause in Stripe (E6c) shows "Billing for Pro is paused. Pro ends on [date] unless
    it's resumed."; a cancellation ending Pro sooner says that instead.
  - `tests/seats-app.mjs` (in `npm test`), 27 checks; `tests/notify-admins.mjs` 50; the seats
    sheet and the `seats` intent in `tests/entitlements.mjs` and `tests/billing-app.mjs`
    updated. 27 breaks made on purpose: 26 caught by the suites (one after a tighter test:
    observers made before the seats come down), and `send-invite`'s seat checked by eye, as
    nothing runs that function in Node. `npm test` 2227, with two suites that failed under
    load passing alone; SQL suite 762. 20 breaks made on purpose, all caught (three after tighter tests: the
    room note's words, Delete on a report record, the line's tone). `npm test` 2169 with the
    one suite that timed out under load passing alone; SQL suite 760.

##### E6g. One Free team per trade, and Custom List on Pro (0021)

- `packs.trade` (`av`, `electrical`; `core` and none for landlords).
- `create_organisation()` and `choose_starter_pack()` refuse a second Free team in a trade
  the person already owns one in (402, hint `upgrade`).
- `team_visit_limit()` gives 0 to a Free team whose owner already owns a Free team in the
  same trade that was Free first (a `free_since` on the plan row). Default D14:
  `transfer_ownership()` counts the same.
- `gate_visit_pack()` refuses a new `custom` visit on Free once limits are on (402, hint
  `upgrade`). Custom visits already there stay viewable, and an open one can be finished.
- SQL tests.
- How E6g came out (migration 0021, not applied):
  - `packs.trade`: `av`, and `electrical` for `vic_rental`, `qld_electrical` and
    `electrical_general` (G2's state packs set theirs as they're added). A team's trade is its
    starter pack's; a landlord or agency has none, so isn't counted (D15).
  - Making a second Free team in a trade the person owns one in is refused, 402 with hint
    `one_free_team` (still an upgrade to the app), "You already have a Free AV team. Each
    person has one Free team per kind of work: upgrade that one, or make this one on Pro."
    The sign-up screen's six-argument call goes through the same check. A Free team's
    starter swap into such a trade is refused the same way; within its own trade it's fine.
  - `create_organisation_for_pro()` (the sign-up call's six arguments) makes it anyway, for
    E6h's "make it on Pro": the refusal is guidance, and the guard is the inspection. Such a
    team, or any second Free team in a trade, gets a monthly limit of 0, with its own words
    when a visit is refused ("Another Free team you own does this kind of work…"), and
    `team_entitlements()` says `free_elsewhere` for the usage line.
  - Who keeps the inspection goes by the later of when the team became Free and when its
    owner became its owner: `subscriptions.free_since` (kept by a trigger; Pro ended by the
    clock counts from that end) and `team_members.owner_since`. So a team dropping to Free
    beside an older Free one has none, and so does one handed over to someone who already
    owns one (D14), even if it was Free first. Ties go by team id.
  - Custom List: as planned. A refused start uses nothing.
  - 0021 replaces functions from 0015, 0018 and 0020: re-running any of those means running
    0021 again after (its header, and `stripe.md` step 8, sub-steps 15 and 16).
  - 20 breaks made on purpose: 19 caught (three after new tests: Free again before a newer
    team, a swap within a trade beside another Free team, 0021's copy of the add-on rule).
    The one left can't happen: a landlord holds no starter pack, so counting landlords
    changes nothing; the check is kept as a margin.
  - SQL suite 801 (37 new). Older tests that gave one person a second team in a trade now
    make it for Pro, or with another person where the call itself is what's tested; one that
    started a Custom List on Free makes the team Pro first.

##### E6h. One Free team per trade, and Custom List on Pro, in the app

- Sign-up and a new team on the Teams page: the refusal offers Pro for the new team.
- Start custom list and Settings' Custom List tab go behind the upgrade sheet on Free.
- A Free team with no free inspection (D11) says why on the usage line.
- Browser tests.
- How E6h came out:
  - Sign-up's own screen is only for someone with no team yet, so it can't meet the refusal;
    the Teams page's "Create a team" can. Refused with hint `one_free_team`, it shows the
    database's words and "Make it on Pro": one seat (with its price) and any add-ons picked,
    and until it's paid the team has no free inspection. That makes the same choice again
    with `create_organisation_for_pro()` and goes straight to Checkout (`payForPro()`). "Not
    now" leaves it. Any other refusal is said as before.
  - A team with no free inspection because another has it: the usage line says "No free
    inspection for this team: another Free team of its owner's does this kind of work and has
    it. Upgrade this team to Pro to start visits here.", Start says "Upgrade to start", and a
    refused start's sheet says "Another Free team has the free inspection".
  - The Custom List on Free (limits on): Start says "Upgrade to start" and a refused start
    gets "Custom lists come with Pro"; Settings' Custom List tab is marked Pro and opens the
    same sheet instead of the list. On Pro, or with the limits off, as before.
  - `api.getEntitlements()` reads `free_elsewhere`.
  - `tests/free-teams-app.mjs` (in `npm test`), 32 checks; `tests/entitlements.mjs`'s "never
    for a core workflow" now says a core workflow needs Pro on Free. 19 breaks made on
    purpose, all caught (three after new checks: `api.js`'s `free_elsewhere` and
    `create_organisation_for_pro`, and a Custom List tab left open when the team drops to
    Free). `npm test` 2266, all passing.
  - Test runs write screenshots and spreadsheets into the repo root (an existing habit of the
    suites); one, `settings-report.xlsx`, stopped the dev server's file watcher mid-run.

##### E6i. Re-check, then the switch

- A fresh `max` session reviews only what E6c–E6h changed (0.1).
- M.D. applies 0015–0021, deploys the functions and runs `stripe.md`'s tests in test mode.
- With M.D.'s go-ahead: `update public.app_settings set enforce_limits = true;`

##### The E6i re-check (11 November)

A fresh `max` review of only what E6c–E6h changed (0.1). It was read-only, and its probes ran on
the local test database only. The fixes hold:

- Observers write nothing, through tables, the database's functions or storage.
- Nobody gets more people working than the seats paid for, and the seat checks don't race.
- Nothing is added without paying.

It found:

| # | Severity | In one line | Fixed in |
|---|---|---|---|
| R1 | Medium | the free inspection was counted per team: delete the Free team, make a new one, and it was back the same month | E6j |
| R2 | Low | hand a used team to a second account, and the owner's next Free team had one | E6j |
| R3 | Low | a full Pro team's join code, used, left and used again, emailed every owner and admin each time | E6j |
| R4 | Low | an observer could read a check's reminder token and switch the client's reminders off for good | E6j |
| S1 | hardening | a pack added later without a trade wouldn't be counted by D11 | E6j |
| S2 | functional | an admin without a seat can't change how often checks are due | E6j |
| S3 | docs | re-running 0005, 0006 or 0008 alone undoes E6c, E6e and E6g | E6j |
| T1 | test mode | a payment method that settles later could let an addition through before it's paid | E6j |

> **M.D.'s note (11 November):** R1–R4: fix as recommended. Then, after the advice: S1, S2, S3
> and T1 as recommended too. A pack must have a trade. How often checks are due stays with the
> role, so an owner or admin without a seat can change it. Write down that re-running an older
> migration means running every later one again, and test it. Only cards in Stripe's payment
> methods, checked in `stripe.md`.

The review and its probe scripts are in the session notes, outside the repo. M.D.'s test-mode run
and the switch (E6i's last two points) wait for E6j.

##### E6j. Fixes from the re-check (0020, 0021)

- R1, R2: count each free inspection on the team's owner too, per trade per month, in a table
  that isn't deleted with a team. Refuse past the team's own allowance on either count.
- R3: the `joined_as_observer` notice once a day per person.
- R4: signed-in users can't read `compliance_items.reminder_token`.
- S1: every pack but core must have a trade.
- S2: `set_workflow_interval()` (owners and admins) works without a seat.
- S3: the headers and `stripe.md` say to run every later migration again after re-running an
  older one alone, and the SQL suite proves it.
- T1: `stripe.md` has only cards switched on in Stripe's payment methods, and
  `stripe-setup --check` reminds you to check it.
- SQL tests for each, broken on purpose in turn.
- How E6j came out (0020 and 0021 changed in place, still unapplied):
  - R1, R2 (0021): `owner_usage` counts each inspection that a team not on Pro starts on its
    owner, per trade per month. It's kept when a team is deleted or handed over, and nobody
    signed in can read or write it. `count_inspection()` refuses past the team's own allowance on
    either count, saying the inspection "has been used in another team of this team's owner"
    when it's the owner's count. `free_elsewhere()` still decides which team may use it, so D11's
    "the team that was Free first keeps it" stands. Pro's visits aren't counted on the owner, and
    a team given more (a launch offer) still has its number. `team_entitlements()` gives the
    larger of the two counts as `visits_used`, so the usage line and Start agree with the
    database without any change to the app.
  - R3 (0020): the notice carries a `once_key` per person per day. Someone else joining is still
    told of.
  - R4 (0020): signed-in users read every column of `compliance_items` but `reminder_token`.
    Nothing in the app read it, and the due list works as before. A column added to the table
    later needs its own select grant. Re-running 0007 grants the whole table again, so run 0020
    and 0021 again after it (`stripe.md` step 8).
  - 0020's check gains `tokens_hidden`, and 0021's gains `counted_per_person`.
  - SQL suite 827 (26 new). 8 breaks made on purpose, all caught (three after making their
    checks report rather than stop the suite). The re-check's probes, run again, find R1–R4
    closed: one free inspection a month per person in a trade however teams are deleted or
    handed over, one notice for any number of joins in a day, and no token for anyone signed in.
  - S1 (0021): a trigger after the row is written, `packs_keep_trade`, refuses a pack other than
    core without a trade, so a G2 pack is added with its trade in the same insert. Not a check
    constraint: Postgres tests one on the row an upsert proposes, before the conflict makes it an
    update, and 0006's re-run upserts its packs without a trade. 0021's `trades_set` includes it.
  - S2 (0020): 0020 takes over 0007's `set_workflow_interval()` unchanged but for a mark it sets
    on its own writes for as long as it runs. The seat trigger lets those writes to
    `compliance_items` through for the team's owners and admins. An admin without a seat now sets
    the team's interval and a client's. A member without a seat still can't, and nobody without
    a seat can change a check directly. The mark ends with the call, so a later write in the same
    transaction is checked (tested). In the app, the team's interval is in Settings; a client's
    own is on the client's page, which people without a seat don't open.
  - S3: 0015's, 0018's and 0020's headers, and `stripe.md` step 8, say that re-running any
    migration by itself means running every later one again, in order, up to 0021. The SQL suite
    now re-runs 0006 alone and shows the damage: two `create_invite` overloads, so a two-argument
    invitation doesn't resolve; a seat gate that doesn't watch seats; Pro not ended by a pause.
    Then it runs 0007–0021 again and shows everything back.
  - T1: `stripe.md` step 1 turns off every payment method that settles later (BECS Direct Debit
    above all), since Checkout and the portal offer whatever is on; test 10 checks it.
    `stripe-setup --check` prints a `?` line for it, as for retries, rather than reading the
    setting itself.
  - SQL suite 840 (13 more); stripe-setup 39. Breaks: the trade trigger left out, intervals still
    needing a seat, the mark left on after the call, and the `?` line dropped. All caught.

##### E6k. Stripe's own pause keeps the paid month (0023)

- Found in the test-mode run (28 December, test 9). Stripe's dashboard offers **Pause
  subscription** first, with **pause collection** as a link inside it. Pause subscription makes
  the status `paused` and cuts the period short, so the period end it sends is the moment of the
  pause. `apply_billing()` took that as the day Pro ends: the team was on Free at once and lost
  its add-on, against M.D.'s note in 2.6. E6c's tests had assumed it sent the paid month's end.
- 0023 replaces `apply_billing()`, nothing else in it different. For Stripe's `paused`, Pro ends
  at the period end already on the plan row, from before the pause; if a payment was overdue, on
  day 7 of that. The first pause's date stays, and a new subscription never gets an ended one's.
- Not in the code: whether Stripe credited the unused days. `stripe.md` says to choose **Don't
  credit**.
- SQL suite 854 (14 more). Breaks: the old rule, no 7-day limit, another subscription's month
  used, the first pause's date forgotten. All caught.
- Also from the test run (M.D., 29 December): with a live key `stripe-setup` makes no price for a
  pack still marked `proposed`, and reports one that's on sale, since `billing` sells whatever
  has a price. In test mode they're made as before. stripe-setup 48 (9 more); 5 breaks, all caught.
- `main` merged into the branch (29 December): room photos, 0022. Its photos follow this phase's
  rules with no change to either side: an observer looks but can't add, move, describe or delete;
  a switched-on Free team's second person is an observer; a pause that has ended Pro stops new ones
  and keeps the rest. 0022 replaces 0007's attachment gate, so it's in the re-run order too. SQL
  suite 923 (15 for the two together); 3 breaks, all caught.

### Phase F — Reminders (M.D.'s note in 2.8)

#### F1. Daily reminder job

- A `daily-reminders` Edge Function, run each morning Sydney time by Supabase Cron.
- It picks items where all of these hold: the team is Pro with reminders on, the client has
  reminders on, the item is active with reminders on, `next_due_on` is within
  `remind_days_before`, and `last_reminded_at` is empty. It skips any check on the opt-out
  list from step A3b (asking `reminder_opted_out()`), whatever the item's own switch says.
- It records on the check the address each reminder went to (a `last_reminded_to`, say),
  and `reminder_opt_out()` keys the opt-out on that address, so a click counts for the
  person who was emailed, even if the client's contact has changed since.
- It also picks alarms entering the expiry window with no `expiry_reminded_at`.
- It sends one email per client contact per site, listing the checks due and the alarms
  expiring, with "Book your re-check" (the electrician's contact details) and a "No longer
  needed" link carrying the item's `reminder_token`.
- It sets `last_reminded_at` and `expiry_reminded_at`, and logs each send.

#### F2. "No longer needed" page

`#/stop/<token>` calls `reminder_opt_out()`, confirms "Reminders for [site] are off", and
notifies the electrician. It calls it when the client presses a button on the page, not
when the page loads: some mail scanners open every link in an email.

#### F3. Switches

Built in C3 and C4: team, client and individual check.

#### F4. Landlord reminders

Whether landlords get reminders about their own tracker is decision D8. Not in the first
release by default.

### Phase G — More packs (M.D.'s note in 2.1)

#### G1. Baseline

Ship `electrical_general` with step B1, using the lists in 3.5.

#### G2. One pack per state

For New South Wales, South Australia, Western Australia, Tasmania, the ACT and the
Northern Territory, and for Queensland's electrical check:

1. Research the official rules and forms: rental electrical and safety switch
   requirements, smoke alarm rules, intervals, who may do the work, and what the record
   must show.
2. Write the test list in the shape of 3.3, with an electrical safety check and a smoke
   alarm check.
3. Have a licensed electrician check it.
4. Add the pack and workflows to the catalogue, fixing intervals where the law sets them.
5. Add the pack file to the app.
6. Release it, and give it free to that state's teams on `electrical_general`. The locks
   from step A3b bind the SQL editor too: a check's site, team and obligation can't be
   changed, and its `satisfied_by` must match its obligation. So moving those teams' existing
   checks onto the new pack's workflows needs new checks made alongside, or a migration that
   sets the triggers aside deliberately.

### Phase H — Tests and docs

- Extend `tests/rls.mjs` with the cross-team rules: landlords never see a provider's
  clients, sites, visits or notes; reports reach them only through deliveries; seats;
  photos; plans can be read but not written.
- Add an end-to-end suite for each new feature.
- Update `docs/editions/data-model.md`, `README.md` and `tests/README.md`.

---

## 5. Open decisions (with defaults)

| # | Decision | Default in this plan |
|---|---|---|
| D1 | Pricing for Pro per seat and for add-on packs | settled with M.D. (9 November): Pro $29 per seat a month, an add-on pack $15 a team a month, in AUD. Pemcora isn't registered for GST, so that's the whole price (prices made "inclusive" in Stripe for later). Landlords and agencies get the same Pro |
| D2 | Can a Free team buy an add-on, or do add-ons need Pro? | add-ons need Pro: confirmed with M.D. (9 November) |
| D3 | A Victorian electrical check and smoke alarm check at the same house on the same day | 2 inspections |
| D4 | After Pro ends, visits still open | stay editable |
| D5 | Public view of report links | 90 days |
| D6 | Landlords uploading their own certificates | Pro |
| D7 | AV sites with no PM visit yet when a regular interval is set | "Not done yet", no due date |
| D8 | Reminders for landlords about their own tracker | not in the first release |
| D9 | Who can upgrade and manage billing | owners and admins |
| D10 | Store lease dates for Queensland rentals (due within 30 days before each lease) | not yet; the 12-month repeat stands in |
| D11 | One person running several Free teams, each with its own inspection a month | settled with M.D. (11 November): one Free team per person per trade (2.3) |
| D12 | Unsaved work on a device that finds it was signed out from another device (C5) | kept for the next sign-in there, as Sign out's "Keep it" does, since it exists nowhere else; confirm with M.D. at C5 |
| D13 | A Free team's one seat | the owner's, and the owner can give it to another member: confirmed with M.D. (11 November) |
| D14 | A Free team handed over to someone who already owns a Free team in that trade | no free inspection, as a team dropping to Free (2.3): confirmed with M.D. (11 November) |
| D15 | Landlord and agency accounts under D11 | not counted: they hold no pack and no inspections: confirmed with M.D. (11 November) |
| D16 | A cap on observers on Pro | none, since they're read-only: confirmed with M.D. (11 November) |

## 6. Known limits

- Each report goes to one email address, so an agency can't yet pass a report on to the
  owner inside Pemcora.
- Reopening a completed visit doesn't roll back due dates, and completing it again doesn't
  move them on.
- Your logo on reports is only a soft limit while PDFs are made in the browser.
- A team that deletes every visit under its starter pack, and has sent no report under it,
  can swap it, but it loses that work and the month's inspection isn't given back.
- A file uploaded to `reports/` that no delivery names stays there: nothing can delete
  report files. A cleanup of unnamed ones would be a later step.
- A device that was offline shows other devices' changes only after its next load, once it
  has sent its own. An open session doesn't refresh itself, online or off.
- A refused visit whose site has since been deleted can only be discarded. Its data stays on
  the device until then, but there's no site page left to open it from.
- The usage line is only as fresh as the last read, so it can lag behind a visit started on
  another device. Nothing depends on it: Start always asks the database.
- Only owners and admins can delete a report record, but any member can still reopen a
  finished visit or delete a whole visit, with its records, by calling the database directly.
  The screens don't offer either to a member. Reopening keeps the first completion date, and
  a deleted visit's inspection isn't given back.
- A device signed out from another one keeps working until its current login token runs out,
  up to an hour (the project's token lifetime). A shorter lifetime narrows that window; making
  it immediate would mean checking the login on every request. The Account card says so.
- A lost device that never connects again keeps what it held: B3b opens the app with no
  signal, and only a renewal that reaches the Auth server tells it to wipe. The Account card
  says so too.
- Until 0010 is applied, the Account card can only sign out all other devices at once.
- Saving a report as someone with no landlord or agency account makes the account first,
  then saves. If the report went to a different address, the account is made anyway and the
  save is refused: `report_preview()` never reveals the address, so the page can't tell
  before `claim_report()` does. The account stays, empty.
- A sign-up made to save a report comes back to it only on the device it was made on. On
  another, they open the email's report link again.
- A report that the database refuses after its PDF is uploaded (over the cap, say) leaves
  that PDF in the team's report folder, and so does a withdrawn report: nothing in that
  folder can be deleted (0007). Nobody outside the team can reach either.
- A PDF made with no signal has no label photos: they're fetched from the team's photo folder
  when the PDF is made. The page says so.
- A label photo needs a connection when it's taken: the device keeps no copy to send later
  (M.D.'s choice for C2). Everything else about the item saves offline. A photo replaced by a
  newer one stays in the bucket, and the screens show only the newest.
- An observer can't export reports only because the app doesn't offer it: PDFs and
  spreadsheets are made in the browser from data an observer may read. The database refuses
  recording an export and refuses sending (2.7).
- One person with several email addresses counts as several people for D11's one Free team
  per trade.

## 7. Sources for the pack lists

- [Energy Safe Victoria — Electrical Safety Check Report form](https://www.energysafe.vic.gov.au/pdfs/electrical-safety-check-report-online-form)
- [Energy Safe Victoria — sample Electrical Safety Check Report](https://app.production.energysafe-vic-gov-au.sdp3.sdp.vic.gov.au/sites/default/files/2022-12/ElectricalSafetyCheckReport_sample_May2021.pdf)
- [Consumer Affairs Victoria — Rental providers: gas and electrical safety](https://www.consumer.vic.gov.au/housing/renting/repairs-alterations-safety-and-pets/gas-electrical-and-water-safety-standards/rental-providers-gas-and-electrical-safety)
- [Consumer Affairs Victoria — Smoke alarms and fire safety](https://www.consumer.vic.gov.au/housing/renting/repairs-alterations-safety-and-pets/keeping-the-property-safe/smoke-alarms-and-fire-safety)
- [Victorian fire services — Smoke alarm factsheet for rental providers](https://www.cfa.vic.gov.au/ArticleDocuments/381/CFA%20Smoke%20Alarm%20Factsheet%20for%20Rental%20Providers%20-%20July%202021.pdf.aspx)
- [Queensland Fire — Smoke alarm legislation information sheet](https://fire.qld.gov.au/sites/default/files/2021-05/SmokeAlarmLegislationInformationSheet.pdf)
- [Queensland Fire — Smoke alarm installation information sheet](https://fire.qld.gov.au/sites/default/files/2021-05/SmokeAlarmInstallationInformationSheet.pdf)
- [Residential Tenancies Authority (QLD) — Smoke alarms](https://www.rta.qld.gov.au/during-a-tenancy/maintenance-and-repairs/smoke-alarms)
- [CEHL — Safety related activities guide and checklist](https://cehl.com.au/wp-content/uploads/2024/06/SAFETY-RELATED-ACTIVITIES-Guide-and-Checklist-1.pdf)
