# Verification suites

Headless browser checks driving the real app against real `localStorage`. They
seed data, click through the UI, and assert against what actually landed in the
store — not against component internals.

## Running them

The dev server must be up first, on port 5173:

```
npm run dev
```

Then, from the project root:

```
node tests/shell.mjs                   tests
node tests/pm-export.mjs               tests
```

Each script takes an optional output directory for screenshots; it defaults to
the current one. Run them from a directory you don't mind PNG files landing in.

| Suite | Covers | Checks |
|---|---|---|
| `shell.mjs` | nav, collapse to rail, drawer, brand plate | 16 |
| `new-client-form.mjs` | the six required fields, floors/rooms, focus | 18 |
| `new-client-locations.mjs` | multi-location clients, duplicate detection | 19 |
| `edit-client.mjs` | search/filter, locations, editing, renames | 29 |
| `pm-visits.mjs` | visit states, room list, add room | 22 |
| `pm-room-tests.mjs` | test lists, sections, troubleshooting, complete | 23 |
| `pm-export.mjs` | Excel export, revisions, remembered choice | 26 |
| `custom-list.mjs` | the unbuilt gate, own template, own visit history | 18 |

`packs.mjs` is not a browser suite and needs no dev server: it imports the pack
registry (`src/data/packs/`) and `templateStore.js` straight into Node and holds
them to the catalogue in `supabase/migrations/` — every pack and workflow there
has an entry, the AV lists are the ones Pemcora shipped with, and every seed
becomes a template with only the fields step B2 defines, and each workflow's interval is the
catalogue's (38 checks).

```
node tests/packs.mjs
```

`template-types.mjs` is the same kind of suite, for step B2's test and section
types (`src/lib/testTypes.js`): what each answer type keeps and when it is a
fail, a template using every type round-tripping through the store, coverage
gaps, the report snapshot (`src/lib/reportSnapshot.js`) for a whole-site visit
with items and readings, whole-site fails reaching Home, and the Excel export —
including an AV visit, which must export exactly as before, and an electrical row answered
"Defect found" counting as a fail (80 checks).

```
node tests/template-types.mjs
```

## Offline and multiple devices

Three suites, from the rules up to the real thing. All three cover the five cases
step B3 asks for: a reload with unsaved changes, a dropped connection mid-visit, a
visit continued the next day, two devices on the same visit, a refused offline start.

| Suite | Runs against | Checks |
|---|---|---|
| `save-queue.mjs` | Node: the real cache and adapter, with a stand-in database that can lose connections on demand. Also classifies failures as the real Supabase client reports them | 241 |
| `offline.mjs` | A real browser and real device storage, through the real screens, with browser contexts as devices sharing the stand-in. Checks `api.js` against PostgREST's real answers. Every request off the machine is refused | 130 |
| `offline-e2e.mjs` | The live project. Not in `npm test` | |

`offline-open.mjs` is step B3b, opening with no signal. Only a production build has a
service worker, so it builds one under `node_modules/.cache` (not `dist/`) and serves it
itself, with a backend address that doesn't exist, so nothing can reach the live project.
It covers an expired login, working a whole visit and exporting its report with no
connection, a network that goes nowhere, signing out offline, a deploy getting through, and
how the app reads what a team has, a new person going through the real gate, and a device whose
login was ended from another device, opening or already open: the sign-in screen saying so, and
only work that exists nowhere else kept (71 checks). The suite runs in `npm test`, or on its own with no dev server:

```
node tests/offline-open.mjs
```

`fake-server.mjs` is the stand-in. It keeps the database rules that matter to saving;
the rules themselves are proved against real Postgres in `docs/editions/test/`.

```
node tests/save-queue.mjs
node tests/offline.mjs
```

`offline-e2e.mjs` proves the stand-in told the truth: real Postgres, real triggers, two
real browser sessions on one account. **It writes to the live project.** It makes a team
of its own and deletes it at the end. It needs the dev server and a confirmed account:

```
node tests/offline-e2e.mjs <email> <password>
```

## What a team has

`entitlements.mjs` is step B4. It runs the rules and the store in Node, then the real screens
in a browser against the stand-in: pages hidden by pack, a landlord's own navigation, the usage
line, the upgrade sheet, the banners, and what happens after paying. A refusal has to be told
by its code, so it checks that a 402 saying anything gets the sheet and anything else saying
"upgrade" doesn't (187 checks). The Teams page and who to ask need a signed-in team, so
`fixtures/mount-plan-pages.jsx` puts them on the page with one, with real requests behind them.
Those checks need `VITE_SUPABASE_URL` in `.env` and are skipped without it.

```
node tests/entitlements.mjs
```

`offline-open.mjs` checks how `DataBoot` reads them in a production build, since test mode
never runs it: with a good login, with no signal, with no such function on the project, and
with an answer that never comes. `offline-e2e.mjs` checks the real `team_entitlements()`.

## Signing up

`signup.mjs` is step B5. The rules run in Node first: every row of the starter table in 2.3,
and what can be chosen yet. Then Team Setup, the Teams page's form and the "Your pack" card run
in a browser, both with everything open and as the live site has them, and the suite reads back
what they asked the server to create (136 checks). What the server does with it is in the SQL
suite, and `offline-open.mjs` walks a new person through the real gate in a production build,
including a team made with its answer lost.

```
node tests/signup.mjs
```

## The workflow page (Phase C)

`workflow-pages.mjs` is step C1c. In Node: every workflow's page, name and route come from
the pack registry, Home names a visit by its own workflow, a pack still marked proposed is
never assumed, and room types go only to a team whose packs have them. Then in a browser in
test mode, with a team's plan put on the page as DataBoot would: an AV team's screens are as
they were, a team holding the Queensland pack sees its pages, Resume lands on them, and a
room's type is saved from the floor plan editor and from Add room and switches on the sections
it names (35 checks).

```
node tests/workflow-pages.mjs
```

`answers.mjs` is step C1d. A Custom List built with one test of each type and suggested
wording, worked through in a browser: what each type records, a reading kept with its unit and
judged against its limits, a No or a low reading opening the note box, the suggestions and the
one that asks for a timeframe, finishing and exporting refused while a note still says
[timeframe], and the suggestions reworded in Settings, where an AV list shows none (37 checks).

```
node tests/answers.mjs
```

`site-step.mjs` is step C1e. The rules for coverage and items in Node, then a Queensland smoke
alarm inspection walked in a browser: the whole-site step from the room list, alarms added as
they're tested and pinned to their rooms, a bedroom left without one named, a failed alarm
asked why and told it has to be replaced, its fails on the room list and Home, the report, and
an AV visit unchanged (36 checks).

```
node tests/site-step.mjs
```

`signoff.mjs` is step C1f. A Queensland smoke alarm inspection finished by signing off, in a
browser: what the sign-off needs, what's kept with the visit, the report it exports (read back
with ExcelJS), a correction signed again, exporting an open check, and an AV visit finished and
exported as it always was, and a "Defect found" on an electrical safety check shown as a fail
(25 checks).

```
node tests/signoff.mjs
```

`equipment.mjs` is steps C2, C2b and C2d. The rules for item types and expiry dates, and the report's
equipment as the snapshot and the Excel export lay it out, in Node; then a Queensland
smoke alarm site in a browser: the equipment panel before any visit, alarms added and edited with
their own fields, a manufacture date filling in the expiry, expired and soon-to-expire alarms
flagged, a removed one kept under Removed, the whole-site step testing the alarms the panel
added, an alarm replaced from the panel and from a failed alarm's note, one removed, and no
panel on an AV page (69 checks).

```
node tests/equipment.mjs
```

`label-photo.mjs` is step C2c. A photo of a smoke alarm's label, in a browser that answers every
request off the machine itself, as the database and the photo bucket would: the photo made small
before it goes, its record first in the team's own folder and then the file, a failed upload
taking its record with it, the plan's refusal getting the upgrade sheet, no signal sending
nothing, and the Pro tag once the limits are on (26 checks). The photo checks need
`VITE_SUPABASE_URL` in `.env`, though nothing is sent there.

```
node tests/label-photo.mjs
```

`client-settings.mjs` is steps C3, C3b and C3c. The interval rules in Node, then a browser with
the team's packs put in place as the app reads them, answering every request off the machine
itself: an AV team's Settings with no licence numbers, a team doing electrical checks recording
the business's licence and REC numbers and the technician's own, the sign-off filling it in, the
report printing the business's, the team's reminders switch, a client's contact and reminders
switch on Edit Client, and how often checks are due for the team and for one client, refused,
offline, and never for one the law fixes (36 checks).

```
node tests/client-settings.mjs
```

`due.mjs` is steps C4 and C4b. The Due page's rules in Node, then the page in a browser
answering every request off the machine itself, as `due_list()` and `due_opt_outs()` would: the
list in its order, named and dated in words, filtered by client, each check's reminders switch
and a refusal, "no longer needed" from the opt-out list, the page before 0009 is applied, the
last list kept on the device without the contacts' emails and shown dated with no signal, and a
landlord's `/due` left as it was (33 checks).
`offline-open.mjs` checks that signing out removes the kept list.

```
node tests/due.mjs
```

`devices.mjs` is step C5b. Naming a device from its browser details and finding this device
in its own token, in Node; then the signed-in devices list put on the page by itself (it only
renders with a real login): this device first, signing one out and all the others after
asking, a refusal, the list before 0010 is applied and with no signal; and `api.js`'s calls
against the answers the database gives (27 checks). `devices-e2e.mjs` does it for real.

```
node tests/devices.mjs
```

`renewal.mjs` is step C5c, in Node with no dev server: telling a login ended elsewhere from a
renewal that just failed, by the Auth server's error code, never its message (10 checks).

```
node tests/renewal.mjs
```

`pdf.mjs` is step D1. In Node, PDFs built from an AV visit and a Victorian electrical check
are read back with pdf.js for what they print and where: who it's from with licence and REC
numbers, a revision on every page, fails with their notes, "Ω" and "—", the equipment, the
sign-off with its signature, the logo and when it's left off, wrapping, and nothing off the
page or over the footer. Then "Export PDF" in a browser: a PDF named as the Excel report,
counted as a revision, signed off first where the check ends that way. And the Victorian
check laid out as ESV's form: sections A to F in order, the previous check's and the smoke
alarms' dates from the site's records, defects under F, and the certification. And label
photos: under their item, fetched in one request, left out with no signal and the page saying
so, a photo that can't be read skipped (49 checks). The photo checks in the browser need
`VITE_SUPABASE_URL` in `.env`, though nothing is sent there.

```
node tests/pdf.mjs
```

`deliver-report.mjs` is step D2b, in Node with no dev server. It loads the Edge Function's own
`index.ts` (Node strips its types; a hook stands in for the Supabase client, and `Deno`, the
database's answers and Resend are stand-ins too). It checks the function sends as the caller,
never with a service key; a refusal comes back with its code and hint, the daily cap as a 429,
with no email; the email's business, site and date come from the row the database wrote, and
"Send again" goes to the address it was first sent to; From is Pemcora's address named
"<business> via Pemcora", replies go to the business, and nothing typed adds a header or HTML;
and with no mailer, or one that fails, the link still comes back (42 checks). Needs Node 22.18
or later.

```
node tests/deliver-report.mjs
```

`send-report.mjs` is step D2c, in a browser with the report bucket, the `deliver-report` function
and the database answered by the test. Only a finished visit on a signed-in team offers "Send
report", with the client's contact email filled in, and not with no connection or no address.
The PDF goes to the team's report folder first, then the function gets its path, the visit,
the snapshot and the address. A send is a revision, asked as Export PDF asks. The daily cap's
refusal is shown in the database's words and records no revision. With no mailer, or the
function not deployed yet, the link is handed over and never called emailed. The sent list:
"Send again" for that delivery, "Withdraw" until it's saved. A note still saying `[timeframe]`
is refused before anything leaves the device (34 checks). The sending checks need
`VITE_SUPABASE_URL` in `.env`, though nothing is sent there.

```
node tests/send-report.mjs
```

`report-link.mjs` is step D3a: the link's helpers in Node, then the `#/r/<token>` page in a
browser with `report_preview()` answered by the test. The page opens for whoever holds the
link, in front of the sign-in gate, and from inside the app too. A malformed link asks the
database nothing, and an unknown one says it isn't valid. A working link shows who sent it
with their numbers, what, where, when, the outcome, the sign-off, a revision, and each issue
with its note. An expired link names who to ask and a saved report asks them to sign in,
neither showing anything of the report. With no connection it says so and tries again.
Step D3b: "Open the PDF" opens the five-minute link `report-file` gives in a new tab that can't
reach back, asking with the link's token alone; a refusal is shown in the function's words and
its tab closed; no connection says so; a report sent without a PDF has no button (36 checks). The page checks need `VITE_SUPABASE_URL` in `.env`, though nothing is sent there.

```
node tests/report-link.mjs
```

`report-file.mjs` is step D3b, in Node with no dev server, like `deliver-report.mjs`: it loads the
function's own `index.ts` with stand-ins. A link to the PDF is given only while
`report_preview()` would show the report: not for one saved or filed into an account, past its
90 days to the second, or with no PDF. It reads one row by token, only the four columns it
decides by, and signs exactly that file in the report bucket for five minutes. A token that isn't
one asks the database nothing (29 checks).

```
node tests/report-file.mjs
```

`report-save.mjs` is step D3c: the saving helpers in Node, then the page in a browser with the
sign-in server and the database answered by the test. It signs in through the page's own form
with a made-up account. Signed out, the report offers an account, and a sign-up made for it
comes back to it once, after the email is confirmed. Someone with no landlord or agency account
makes one there, named from their address, and the report is saved into it by its token. A
report not filed by itself asks which property: one in the account, or a new one at the report's
address under its owner, the electrician's client name filled in, an owner of that name already
there reused and a new name making a new owner. One filed by itself says where; with two
accounts they choose. The wrong address is offered a way to sign out; the sender is told only
the recipient can save it. An expired link can still be saved. A saved report opens for its own
account, its PDF through that account's access, and for no one else (43 checks). The page checks
need `VITE_SUPABASE_URL` in `.env`, though nothing is sent there.

```
node tests/report-save.mjs
```

`reports.mjs` is step D4b: a landlord's Reports page in a browser, with `received_reports()` and
the report bucket answered by the test and the account's properties on the device. The reports
are asked for by the account, the ones not filed first, each saying what, from whom, where, when,
how it went and where it's filed. A PDF opens through the account's own access; one sent without
says so. Filing makes the property in the device's copy under its owner, then files the report
under it; a filed report can be moved; one whose site files itself can stop that, after asking.
No reports, and no connection, each say so (23 checks). The checks need `VITE_SUPABASE_URL` in
`.env`, though nothing is sent there.

```
node tests/reports.mjs
```

`properties.mjs` is step D4c: `src/lib/properties.js` in Node (when a check is overdue or due soon,
the order of properties, checks and reports, a site that files itself named once), then a
landlord's Properties page in a browser, with `compliance_items`, `received_reports()` and the
report bucket answered by the test. Each property shows by address under its owner, asking for
the account's own records only; what's due, overdue first, with when it was last done, a check
switched off left out; the reports filed there, newest first, each opening its PDF; a site that
files there by itself named once, and "Stop that" stopping it by its latest report. A property
added on the device goes under an owner already there or a new one, and the same address twice
is refused. With no connection the properties still show and the page says what needs one; with
none, it says how they arrive (30 checks).

```
node tests/properties.mjs
```

`landlord-checks.mjs` is step D4d: the certificate rules in Node, then a landlord's own checks on
the Properties page and the landlord Due page in a browser, with `compliance_items`, the photo
bucket and `due_list()` answered by the test. A check needs its name, every 1 to 120 months, and
when it was last done; it's sent as the account's own (`own:…`) check at that property and
shows when it's next due; the same name twice is refused in words. A check a report keeps has no
actions. "Done again" moves it on, saving only the date. A certificate is a PDF or a photo up to
10 MB, kept in `<team>/checks/<check>/`, named by the check and opened from it; replacing it
takes the old file away; the bucket's refusal says certificates are Pro's; on Free with limits
on there's no way to add one. Removing asks first, removes only a check entered by hand, and its
certificate with it. The Due page lists the landlord's checks by their own names, filtered by
owner, with no reminder switches (31 checks).

```
node tests/landlord-checks.mjs
```

`stripe-webhook.mjs` is step E1b, in Node with no dev server, like `deliver-report.mjs`: it loads
the function's own `index.ts` with stand-ins for `Deno`, Stripe's API and the database, and
signs events with Node's own HMAC rather than the function's. Nothing is read or written for an
event with no signature, another secret's, one changed after signing, or one over 5 minutes old
(or ahead). Only the six events it listens to, and only subscription ones, are applied; the
subscription is read fresh from Stripe with the secret key, in both of Stripe's API shapes. Its
`apply_billing()` arguments are checked field by field (team from the subscription, Stripe's own
status, Pro seats and packs by lookup key, period end, cancel date, when a payment was declined),
and it's called with the service-role key. Every outcome `apply_billing()` keeps answers 200;
Stripe or the database failing answers 500. No secret appears in what it logs (51 checks).

```
node tests/stripe-webhook.mjs
```

`billing.mjs` is step E1c, in Node with no dev server: `checkout.js`'s rules, then the function's
own `index.ts` with stand-ins for `Deno`, the Supabase client (as the caller) and Stripe's API.
Only owners and admins buy or manage, as `is_team_admin()` says; an admin check that answers
nothing refuses too. Pro is per seat (1 to 200), a pack per team, and packs only with Pro; a
comped team buys packs alone; a landlord buys Pro but no packs; a held pack isn't sold again; a
team on a live subscription gets packs added to it pro rata, once a minute whatever the taps, and
changes seats in the portal. Checkout carries the team on the session and the subscription, the
team's customer when it has one, and no tax. Prices come from Stripe by lookup key, inactive ones
left out. Stripe's own error stays in the log; no secret leaves the function (51 checks).

```
node tests/billing.mjs
```

`billing-app.mjs` is step E1d, in a browser with the billing function and Stripe's own pages answered
by the test. `startUpgrade()` with stand-ins: Pro by the seat, a pack with Pro on Free and alone on
Pro (added to the subscription, waited for, and said), seats and managing in the portal, the portal
when the team is on Pro already, "not yet" when billing isn't set up, any other refusal in its own
words, and the team it's for even when it's another. Coming back: cancelled says nothing was
charged, done waits for the plan, and the word comes off the address. The billing card (owners and
admins only): the plan, Pro's price for the seats chosen, packs with prices and the pick from
sign-up, Upgrade to Pro and Manage billing going to Stripe, and saying so when billing isn't set up.
The upgrade sheet going to Checkout, for Pro or the missing pack. Sign-up: add-on prices, Checkout
for the new team with one seat and the add-on, and only noting them when billing isn't set up. And
coming back from a cancelled Checkout in the app itself. Then step E4b, the declined-card banner:
a member sees it with its deadline and is told an owner or admin can update the card; an owner
and an admin get "Update the card", which opens the portal for the team; not set up, or refused,
it says so in words and stays; and there's no banner when paying normally or past the deadline
(52 checks). The page checks need
`VITE_SUPABASE_URL` in `.env`, though nothing is sent there.

```
node tests/billing-app.mjs
```

`stripe-setup.mjs` is step E1e, in Node against a stand-in Stripe: nothing reaches Stripe. It holds
`scripts/stripe-setup.mjs` to the catalogue (Pro and every pack but core, from the pack registry, at
D1's prices, under the lookup keys the billing function and the webhook look for), to making a price
AUD, monthly, tax-inclusive and only when missing, to reporting a wrong price without changing it, to
`--check` making nothing, to the settings made by hand (account in Australia and AUD, the customer
portal, the webhook endpoint and its six events), to refusing a live key unless asked, and to keeping
the key out of errors and files (34 checks).

```
node tests/stripe-setup.mjs
```

`notify-admins.mjs` is step E5b, in Node with no dev server, like `stripe-webhook.mjs`: it loads the
function itself, with stand-ins for the Supabase client, Resend and `Deno`. The emails: Pro ending
with its date in Sydney and the open visits to finish, a declined card with its deadline and day 6
as the last reminder, add-ons removed and why, an invitation cancelled for want of seats naming the
person, a client turning off reminders, and any other kind still saying there's a notice; each with
a link into the app and why it came; the pack names held to the registry; anything typed escaped
in the HTML and kept to one line. The function: no secret, another or part of it, or anything but
a POST is turned away with nothing read; its own secret, the email key or the app's address not
set says so (no email key leaves the notices waiting); a run takes 25 with the service-role key,
emails each notice once to its owners and admins (at most 50) with the notice's id as Resend's
idempotency key, skips one with nobody to email, and records sent, no_recipients or failed with
Resend's reason, or why it couldn't reach it; the notices not readable is a 500; and recording one
failing doesn't stop the rest (45 checks).

```
node tests/notify-admins.mjs
```

`notices.mjs` is step E5c, in a browser with the Teams page mounted for a signed-in owner and the
database answered by the test. Each kind of notice in one line (Pro ending with its date in
Sydney, a declined card's deadline, add-ons removed and why, an invitation cancelled naming the
person, a client turning off reminders, any other kind), and when it came. The Teams page lists the
notices not dismissed, newest first, asking for just those; with the team's name when there are
several, and a link to deal with it only on the team being worked in. Dismiss takes one off and
records when, for that notice only; refused, it comes back in its place and says why. A link goes
where it's dealt with; anything typed shows as text; no notices, or none to be had, shows no
section and the page still works (21 checks). The page checks need `VITE_SUPABASE_URL` in `.env`,
though nothing is sent there.

```
node tests/notices.mjs
```

`visit-site.mjs` is step E6, in Node with no dev server: a report shows the site as the visit was
done at it (migration 0019). `siteAsVisited()` puts the visit's kept address over the site's
current one and leaves the rest of the site alone; a visit with no copy yet (local mode, offline)
uses the site as it is. The app reads `site` from the database, never sends it, and every report
the visit page makes uses it (9 checks).

```
node tests/visit-site.mjs
```

`devices-e2e.mjs` is the live run for C5, like `offline-e2e.mjs`: not in `npm test`, and
only run by M.D., with a test account, once 0010 is applied. It signs in four times, lists
the logins, ends one from another and the rest at once, checks the ended ones can't renew
and the other can, then has the app in a browser find it was signed out. It makes no team,
changes no data, and ends every login it made.

```
node tests/devices-e2e.mjs <email> <password>
```

## `supabase-e2e.mjs` — the only suite that runs on the real backend

Every suite above runs in test mode on localStorage. This one deliberately does
not: it signs in through the real gate, so the app runs on the Supabase adapter,
then drives the actual UI and checks the rows **from outside the browser** —
because "it still shows on screen" could just be the in-memory cache, and the
point is to prove the data reached Postgres.

```
node tests/supabase-e2e.mjs [email] [password]
```

Needs the dev server and a confirmed account with no team of its own: Team Setup asks
what its team does, and the suite answers AV integration. Sign-up is open on the project
with Confirm email on, so pass an account you've already confirmed. It creates a team
and deletes it, and everything under it, at the end.

The assertion that matters most is that **the floor id the app minted is the
same id the row has in Postgres**. Ids are generated client-side and sent with
every insert; if Postgres generated its own instead, the cache and the database
would disagree about what each row is called and every later update would
address nothing. It is checked behaviourally — a second room added to the same
floor must land on that floor rather than creating a duplicate — because that is
the failure a user would actually see.

## `migrate-e2e.mjs` — the localStorage → Supabase import

```
node tests/migrate-e2e.mjs [email] [password]
```

Seeds a browser with data of the shape the app has always written, signs in,
runs the import from Settings, then checks the rows from outside the browser.
Same account and cleanup rules as `supabase-e2e.mjs`.

Three things it exists to protect:

- **Signing in must import nothing on its own.** The import writes into a shared
  team; it is opt-in, itemised and confirmed.
- **Malformed ids are reminted, not dropped.** This is the one path that reads
  data written by an older build on someone's actual laptop. Ids are remapped
  rather than replaced, because `visit.rooms` is keyed *by room id* — a new room
  id without rewriting that key would silently orphan every result on it.
- **Re-running creates no duplicates and says what it skipped.** A client
  already in the team is skipped by name before any insert is attempted.

## `rls.mjs` — the odd one out

Not a browser suite. It talks to Supabase directly with three real sessions and
asserts the Row-Level Security policies hold:

```
node tests/rls.mjs
```

It needs no dev server, but it does need `.env`. **This is the only way to test
RLS.** The SQL editor runs as a superuser with RLS bypassed, so every policy
looks like it works there whether or not it does.

Two preconditions, both in the Supabase dashboard:

- **"Confirm email" must be off** (Authentication → Sign In / Providers →
  Email). With it on, sign-up returns a user but no session, and the free
  tier's two-emails-per-hour limit stops the suite after the first account.
  Turn it back on before real users exist.
- **The addresses need a domain Supabase accepts.** `example.com` and
  invented domains are rejected outright as invalid. The suite uses
  plus-aliases on the project inbox, which resolve; with confirmation off
  nothing is ever actually delivered to them.

It deletes the teams it creates, and those cascade to every row beneath. The
`auth.users` rows survive — removing those needs the `service_role` key, which
deliberately is not in this repo. Clear them from the SQL editor:

```sql
delete from auth.users where email like '%+rls-%';
```

## Two things they've caught that unit tests wouldn't

- Rooms added on floor 2 landing on floor 1.
- A location's room list showing "Not started" after a completed visit,
  discarding what that visit found.

## What they can't catch

Anything that depends on a **native browser dialog**. `window.confirm` is
auto-dismissed in embedded panes, but Playwright can accept it programmatically
— so a native confirm passes here and silently fails for a real user. That is
why the app uses `ConfirmDialog` instead, and why interactive flows are worth
clicking through in the preview as well.

## Requirements

`playwright-core` (drives your installed Chrome, so no browser download) and
`exceljs` (reads the generated reports back). Both are devDependencies.
