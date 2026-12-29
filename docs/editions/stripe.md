# Stripe in Pemcora: how billing works

**Status (10 November 2026).** E1a is built: migration `supabase/migrations/0015_billing.sql`
with `apply_billing()`, tested locally, **not applied yet**. E1b is built:
`supabase/functions/stripe-webhook`, tested in Node, **not deployed yet**. E1c is built:
`supabase/functions/billing`, tested in Node, **not deployed yet**. E1d is built: the app's
upgrade sheet, "Plan and billing" in Settings, add-on prices at sign-up, and coming back from
Stripe. E1e is built: `scripts/stripe-setup.mjs` and the click-by-click setup below, **not
run against Stripe yet**. E3 is built: migration `supabase/migrations/0016_billing_notices.sql`
with `queue_billing_notices()` and its hourly schedule, tested locally, **not applied yet**.
E4 is built: the day 0, 3 and 6 "payment didn't go through" notices, in the same file, and
"Update the card" on the banner for owners and admins. E5a is built: migration
`supabase/migrations/0017_notice_emails.sql`, which every 5 minutes hands the notices to the
`notify-admins` function to email, **not applied yet**. E5b is built: `notify-admins`, tested
in Node, **not deployed yet**. E5c is built: the Teams page lists the notices, with Dismiss.
E6c and E6d (11 November) build the pre-E6 security review's fixes: add-ons follow Pro, a
pause in Stripe ends Pro at the end of that period, packs and seats are charged at once, seats
change in Pemcora rather than the portal, and the webhook trusts only the team id Pemcora
sets. This page is kept up to date as each step lands. Nothing here is switched on: `app_settings.enforce_limits` stays
`false` until E6.

---

## In short

Stripe holds the card, charges it every month, and keeps the subscription. Pemcora never
sees a card number. Whenever something changes (paid, declined, seats changed, cancelled,
ended), Stripe sends a message (an **event**) to a small server function of ours, the
**webhook**. The webhook checks the message really came from Stripe, then asks the database
to update the team's plan through one function, `apply_billing()`. The app reads the plan
from the database, as it does today.

| Piece | What it does | Built in |
|---|---|---|
| Stripe Checkout | Stripe's own payment page. Takes the card and starts the subscription | Stripe |
| Stripe customer portal | Stripe's own page for changing the card, seats, or cancelling | Stripe |
| `billing` Edge Function | Makes a Checkout page or a portal page for a team, for its owners and admins only (D9), using the person's own login | E1c |
| `stripe-webhook` Edge Function | Receives Stripe's events, checks Stripe's signature, reads the subscription, calls `apply_billing()` | E1b |
| `apply_billing()` | The one database function that writes billing: the team's `subscriptions` row and its add-on `team_packs` | E1a, migration 0015 |
| The app | Upgrade sheet, add-ons at sign-up with prices, coming back from paying, "Manage billing" | E1d |

---

## Paying for Pro, from start to finish

1. An owner or admin taps **Upgrade to Pro** on the upgrade sheet, or picks an add-on pack at
   sign-up (picks made before billing existed are in `teams.addons_wanted`).
2. The app calls the `billing` function with the person's own login and what they want: how
   many seats, and which add-on packs.
3. `billing` checks the person is an owner or admin of that team. It finds the team's Stripe
   customer (or makes one), then asks Stripe for a Checkout page with:
   - Pro, quantity = the number of seats;
   - one line for each add-on pack;
   - the team's id, so every later event can be matched to the team;
   - where to send the person back to: the app, on a success or a cancelled page.
4. The app opens Stripe's Checkout page. The card goes to Stripe only.
5. Stripe charges the card and creates the subscription.
6. Stripe sends events to `stripe-webhook`: `checkout.session.completed`,
   `customer.subscription.created` and `invoice.paid`, in no promised order.
7. For each one, `stripe-webhook`:
   - checks Stripe's signature with `STRIPE_WEBHOOK_SECRET`, and turns away anything else;
   - reads the subscription as it is now from Stripe, with `STRIPE_SECRET_KEY`: the team's
     id, its status, how many Pro seats, which add-on packs, when the paid month ends, and
     whether it's set to cancel;
   - calls `apply_billing()` with the service-role key.
8. `apply_billing()` sets the team's plan to Pro with its seats, adds the add-on packs, and
   records the event so it's never applied twice.
9. The webhook answers Stripe "OK". If anything failed it answers with an error, and Stripe
   tries again, for up to 3 days.
10. The person's browser comes back to the app, which calls `afterUpgrade()`: it reads the
    plan again, saves anything that was waiting on the upgrade, and says "You're on Pro.
    Your visit is saved." The webhook usually lands within seconds; if it hasn't yet, the
    app checks again for a little while (E1d).

**Adding a pack to a team already on Pro.** Checkout starts a new subscription, so it isn't
used for this. `billing` adds the pack to the team's existing subscription instead, and
Stripe sends `customer.subscription.updated`, which follows steps 7 to 9.

**Additions are charged at once (M.D., 11 November).** A team has one billing date, the day
its subscription started. A pack or seat added later is charged straight away, pro rata for
the rest of that month, then renews with everything else on the team's date. If the card is
declined, nothing is added: the app says the card was declined. Nothing can be added while a
payment is overdue, while billing is paused, or while the team isn't Pro. Example: Pro with 1
seat on 2 March is A$29 on 2 March; a second seat on 8 March is about A$23.39 on 8 March; from
2 April both seats are A$58 together.

## Changing things later

**Seats: in Pemcora** (Settings → Plan and billing, E6f; the `seats` action of `billing`).
More seats are charged at once, as above. Fewer goes no lower than the people holding seats
and invited to one: the owner first picks who loses a seat (2.7 of the plan), and the rest of
the month is credited on the next invoice. The portal doesn't change seats: that's how a team
could otherwise lower its seats after people joined and keep them all on Pro.

**Everything else: the customer portal.** "Manage billing" (owners and admins) calls
`billing`, which asks Stripe for a portal page for the team's customer. There they can:

- update the card;
- cancel, which always takes effect at the end of the paid month;
- see and download invoices.

Each change sends `customer.subscription.updated`, and the webhook applies it as above.

**Paused in Stripe.** The portal doesn't offer pausing, but you can pause a subscription in
Stripe's dashboard. The team then shows as Paused and stays Pro until the end of the period it
was paused in, then is Free. Resuming makes it active again. **Subscriptions** → the row's **⋯**
→ **Pause subscription** opens a window with two kinds:

- **Pause collection**, the small link in the grey box: the one to use. The subscription stays
  active and only the payments stop. Choose **Keep paused until you resume it** and keep the
  invoices as drafts. The button there says **Pause subscription** too; in that window it's right.
- **Pause subscription**, the window as it opens. Stripe ends the paid period at that moment.
  Since 0023 Pemcora still keeps the team on Pro until the end of the month it paid for, so
  choose **Don't credit** under **Credit customer**, or the customer gets the days and the money.

To resume the second kind: **Subscriptions** → **All** → the row's **⋯** → **Resume subscription**,
with **Immediately**, **After successful payment** (a declined card leaves it paused) and **Reset
the billing date to now** off, which keeps the team's one billing date. Within the paid month
nothing is charged then; the amount shown is the next renewal's, with its date.

## When a card is declined

1. A monthly payment fails. Stripe sends `invoice.payment_failed`, and the subscription's
   status becomes `past_due`.
2. `apply_billing()` marks the team past due from the time of the failed payment
   (`past_due_since`). The database never moves that date later, however many times Stripe
   says it's still past due.
3. The team stays Pro for 7 days from then. Everyone in the team sees the banner with the
   deadline; owners and admins also get "Update the card", which opens the customer portal
   (E4b), and everyone else is told an owner or admin can. Owners and admins also
   get a "payment didn't go through" notice on day 0 (within the hour), day 3 and day 6, each
   with the deadline (E4a, migration 0016's hourly job), which E5 emails. Found late, only
   the latest is sent; a payment stops the rest; declined again later starts from day 0.
4. Stripe retries the card. Its retries are set to finish within 7 days.
5. If a retry or a new card succeeds: `invoice.paid`, status `active` again, the past-due
   date is cleared, and the banner goes.
6. If every retry fails: Stripe cancels the subscription (a setting), and sends
   `customer.subscription.deleted`. The team moves to Free and its add-on packs are removed,
   with a notice for its owners and admins.
7. Even if Stripe's last message is late, from day 7 the database already treats the team as
   Free (`team_is_pro()`, built in Phase A).

## Cancelling, and when a subscription ends

1. In the portal, the owner cancels. Stripe keeps the subscription until the end of the paid
   month and sends `customer.subscription.updated` with the date it will end (`cancel_at`).
2. The team stays Pro until then. The app shows "Pro ends on [date]" with the open visits
   (built in B4). If they change their mind before then, the date is cleared.
3. A week before the end, and again in the last day, the owners and admins get a "Pro ends"
   notice (E3, migration 0016): `queue_billing_notices()`, run every hour by Supabase Cron, adds each one once
   per end date. E5 shows notices on the Teams page and emails each one to the owners and
   admins, with the visits still open at the time. A team that cancels with three days left
   gets the week notice at once; one with hours left, only the last-day one. Comped teams,
   and teams already past 7 days of a declined card, get none.
4. On the day, Stripe ends it and sends `customer.subscription.deleted`.
5. `apply_billing()` puts the team on Free and removes its add-on packs, with a notice
   (E2). It never touches members, photos, visits, sites or the starter pack. Visits still
   open stay editable (D4). Extra members stay, but nobody new can join.
6. The database already stops treating the team as Pro at `cancel_at`, even before that last
   message arrives.

---

## The events, and what each one changes

The webhook listens to six events. Whatever the event, it reads the subscription fresh from
Stripe, so `apply_billing()` always gets the whole current picture.

| Event | When Stripe sends it | What changes in Pemcora |
|---|---|---|
| `checkout.session.completed` | Checkout was paid | The team goes Pro with its seats and add-ons; the Stripe customer and subscription ids are kept |
| `customer.subscription.created` | The subscription was made (from Checkout) | Same as above; whichever arrives first does it, the other changes nothing new |
| `customer.subscription.updated` | Seats changed, a pack added or dropped, set to cancel or un-cancelled, status changed (past due, active again) | Seats, add-on packs, `cancel_at`, `current_period_end`, status |
| `customer.subscription.deleted` | The subscription has ended (cancelled at period end, or retries ran out) | Free; add-on packs removed with a notice; the subscription id cleared, the customer kept |
| `invoice.payment_failed` | A payment was declined | Past due, from the failed payment's time; Pro for 7 more days |
| `invoice.paid` | A payment went through (each month, or after a decline) | Status active; past due cleared |

How Stripe's statuses map: `active` and `trialing` are Pro; `past_due` is Pro for 7 days;
paused (Stripe's `paused`, or `active` with payment collection paused) is Pro until the end of
the period it was paused in; anything else (`canceled`, `unpaid`, `incomplete`,
`incomplete_expired`, or a status Stripe adds later) is Free. A subscription with no Pro seats
in it is Free too, since add-ons need Pro (D2) and empty seats would mean unlimited. Add-on
packs follow Pro: a team that isn't Pro (past day 7 of a declined card, say) loses them at the
next event, and can't start a visit under one meanwhile.

`canceled` and `incomplete_expired` are final: once one of them has applied, anything later
about that subscription changes nothing (kept as `older`), so a delayed message can't bring an
ended subscription back.

## Twice, late, or out of order

Stripe sends an event again whenever our answer doesn't reach it, and doesn't promise any
order. So `apply_billing()`:

- **Applies each event once.** Every event's id is kept in a table, `stripe_events`. An id
  already there changes nothing.
- **Never goes backwards.** An event made earlier than the last one applied to that team is
  ignored (kept as `older`). A late "declined" can't undo the payment that came after it.
  Stripe times events to the second; two from the same second both apply, which is safe
  because the webhook reads the subscription fresh each time.
- **Takes one at a time per team.** Two events for the same team at the same moment queue:
  the second waits for the first, then sees it.
- **Keeps to one subscription per team.** If someone pays twice in two browser tabs, the
  second subscription is ignored (kept as `other_subscription`) and charges the card anyway:
  that one needs refunding and cancelling by hand in Stripe. Once a team's subscription has
  ended, its next one is taken up.
- **Keeps anything it can't place.** An event naming a team that doesn't exist is kept as
  `unknown_team`, so Stripe isn't asked to resend it for days.

To see anything that didn't apply, in the SQL editor:

```sql
select * from public.stripe_events where outcome <> 'applied' order by processed_at desc;
```

## Teams that are comped

The teams that existed before the editions (yours) are Pro for free, permanently.
`apply_billing()` never changes their plan. If such a team ever pays for an add-on pack, it
gets the pack, and its own AV pack stays comped. Whether a comped team can buy a pack at all
is for E1c to offer or not (question 2 below).

## Who can call `apply_billing()`

Only the service-role key, which lives in Supabase's server functions and never in the app.
Not a signed-in user, not someone signed out. `stripe_events` can't be read by any of them
either; you read it in the SQL editor. On the live project the service-role key has no
privilege on any table (found in D3b), and it doesn't need one: `apply_billing()` does the
writing itself.

---

## Products and prices

No trial (Free already lets a team try Pemcora) and monthly prices only. All in Australian
dollars. Pemcora isn't registered for GST (M.D., 9 November), so the price is the whole price,
with no GST in it or on top. Each price is still made with tax behaviour **"inclusive"**, so
registering later means attaching a GST rate, not changing every price.

| Product | Price | Billed | Quantity | Lookup key |
|---|---|---|---|---|
| Pemcora Pro | A$29.00 | per seat, monthly | the number of seats | `pro_seat_monthly` |
| AV maintenance and commissioning (pack) | A$15.00 | per team, monthly | 1 | `pack_av_monthly` |
| Victorian rental safety checks (pack) | A$15.00 | per team, monthly | 1 | `pack_vic_rental_monthly` |
| Queensland electrical and smoke alarm compliance (pack) | A$15.00 | per team, monthly | 1 | `pack_qld_electrical_monthly` |
| Electrical compliance baseline (pack) | A$15.00 | per team, monthly | 1 | `pack_electrical_general_monthly` |

Landlord and agency accounts buy the same Pro at the same price per seat. They hold no packs.

**How the code knows which price is which: lookup keys.** Each price gets a short name of
ours, its *lookup key* (the last column). `billing` finds prices by these names, and the
webhook reads them off the subscription: `pro_seat_monthly` gives the seats, and
`pack_<id>_monthly` gives the pack. Decided over the two other ways:

- Price ids (`price_1Q…`) stored as function secrets: they differ between test and live mode,
  so every switch means copying ids around, and a new pack means a new secret.
- A table of price ids in the database: one more thing to keep in step with Stripe, by hand.

Lookup keys are the same in test and live, so going live changes only the two secret keys.
To change a price later: make the new price in Stripe and move the lookup key to it (Stripe
offers "transfer lookup key"). New subscriptions get the new price; existing ones stay on the
old one until moved. Yearly prices can be added later the same way (`pro_seat_yearly`, …).

The app shows prices read from Stripe through `billing`, so the price is written in one
place only.

**GST: not registered (M.D., 9 November).** So, for now:

- no Stripe Tax and no tax rate, on Checkout or on invoices;
- A$29 and A$15 are the whole prices;
- neither the app nor an invoice says "GST included" or shows a GST line;
- the ABN goes in Stripe's invoice settings, so it's on every invoice.

If Pemcora registers later, there are two ways, and nothing about the prices changes:

- **Stripe Tax:** add the GST registration in Stripe Tax, and `billing` turns on automatic
  tax. Stripe charges a small fee per payment.
- **One manual tax rate:** "GST 10%, inclusive", attached to every payment. No fee; fine
  while every customer is Australian.

Either way the prices, already "inclusive", then include the GST, and the app and invoices
say so.

---

## What you set up by hand (test mode first)

Everything starts in **test mode**, where no real money moves and only test cards work.
Newer Stripe accounts call it a **sandbox**: the account menu at the top left → **Switch to
sandbox** (or create one). Either is fine. Its keys start `sk_test_`, and it has its own
products, settings and webhook, separate from live.

Stripe moves its menus now and then. If a name below doesn't match, use the search box at the
top of the dashboard with the name in bold.

`scripts/stripe-setup.mjs` makes the products and prices for you (step 3) and, at the end,
checks everything else it can see (step 10), so a missed switch shows up as a ✗ line instead
of a puzzle later.

### 1. The Stripe account

1. Sign in at dashboard.stripe.com. When asked, the country is **Australia**; the currency
   follows (AUD).
2. Switch to test mode, or to a sandbox (above). Stay there for every step below.
3. **Settings → Business → Public details:** the business name customers will see (on
   Checkout, the portal and invoices) and a support email.
4. **Settings → Billing → Invoice template:** add your **ABN** where it offers tax IDs (or in
   the footer if it doesn't). Nothing about GST: Pemcora isn't registered.
5. **Settings → Payments → Payment methods:** **Cards** on (Apple Pay and Google Pay come with
   it). Everything that settles days later off, **BECS Direct Debit** above all. A seat or pack
   added later is charged at once and refused if the payment fails (E6d). A direct debit only
   fails days afterwards, so the addition would go through first and be unpaid until Stripe
   noticed. Checkout and the portal both offer whatever is on here. The script doesn't read
   this setting, so it prints a `?` line to remind you to check it by eye (E6j, from the E6i
   re-check's T1).

### 2. The test secret key

1. **Developers → API keys** (in newer dashboards: **Workbench → API keys**).
2. Under **Standard keys**, the **Secret key**: **Reveal test key**, then copy it. It starts
   `sk_test_`.
3. Keep it to paste in steps 3 and 7. Never put it in `.env`, the app, GitHub or a chat.

### 3. Products and prices, made by the script

1. In a terminal in the project folder:

   ```bash
   node scripts/stripe-setup.mjs
   ```

2. Paste the `sk_test_` key when it asks. Nothing shows as you paste: that's on purpose.
   Press Enter.
3. It makes the five products and prices in the table above, each AUD, monthly, tax behaviour
   "inclusive", under its lookup key, and prints a `+` line for each. Run it again any time:
   it makes only what's missing and never changes a price that's there.
4. The first run then shows ✗ lines for the portal and the webhook. That's expected: steps 4
   and 6 fix them.

It refuses a live key (`sk_live_`) unless run with `--live`, so it can't touch live by
mistake.

### 4. The customer portal

1. **Settings → Billing → Customer portal.**
2. **Payment methods:** on (customers can update their card).
3. **Invoice history** (**Invoice history visible**): on.
4. **Subscriptions:**
   - **Update quantities:** off. Seats change in Pemcora, charged at once, once the owner has
     picked who loses a seat (E6d).
   - **Switch plan:** off. Pro and packs are bought through the app.
   - **Pause subscription:** off, if it's offered.
   - With both off, the whole **Customers can update subscriptions** switch can be off.
5. **Cancellations:**
   - **Cancel subscription:** on.
   - When to cancel: **At the end of the billing period** (not immediately).
   - **Cancellation reason:** your choice; on is useful.
6. **Business information:** your terms of service and privacy policy links, if offered here
   (otherwise they come from Public details).
7. **Save** (top right). The portal does nothing until it's saved once.

### 5. Retries when a card is declined

1. **Settings → Billing → Revenue recovery → Retries** (older dashboards: **Settings →
   Billing → Subscriptions and emails**).
2. **Custom retries** (not Smart Retries), **1, 3 and 1 days** after the previous attempt: the
   card is tried again on days 1, 4 and 5 after the first failure (M.D., 16 November; set in
   live on 15 November and copied to the sandbox). When the first renewal attempt fails: leave
   the subscription **past due**.
3. **If all retries for a payment fail:** **Cancel the subscription**. So a card that never pays
   ends Pro on day 5, two days before the 7-day deadline the app shows (see Known limits).
4. **Revenue recovery → Emails** (or **Customer emails**): turn on the email Stripe sends when
   a card payment fails, with its link to update the card. E4 adds Pemcora's own emails to
   owners and admins on top.
5. **Save.** The script can't read these through Stripe's API, so it prints a `?` line to
   remind you to check them by eye.

### 6. The webhook endpoint

1. **Developers → Webhooks** (in newer dashboards: **Workbench → Webhooks**).
2. **Create an event destination** (older: **Add endpoint**).
3. Events from **Your account**.
4. Payload: **Snapshot**, not Thin. The webhook reads the event's object, which thin events
   don't carry.
5. API version: leave the one it offers. The webhook reads both the older and the newer shape
   of a subscription and an invoice.
6. Select these six events (search each by name):
   - `checkout.session.completed`
   - `customer.subscription.created`
   - `customer.subscription.updated`
   - `customer.subscription.deleted`
   - `invoice.payment_failed`
   - `invoice.paid`
7. **Continue**, destination type **Webhook endpoint**, **Continue**.
8. **Endpoint URL:**
   `https://ygqcmlzanegqjmpbkbwc.supabase.co/functions/v1/stripe-webhook`
   Description: "Pemcora billing". **Create destination**.
9. On the endpoint's page, **Signing secret → Reveal** (or **Click to reveal**), and copy it.
   It starts `whsec_`. Keep it for step 7.

### 7. The two secrets in Supabase

1. Supabase dashboard → the Pemcora project → **Edge Functions → Secrets**.
2. **Add new secret:** name `STRIPE_SECRET_KEY`, value the `sk_test_` key from step 2.
3. **Add new secret:** name `STRIPE_WEBHOOK_SECRET`, value the `whsec_` secret from step 6.
4. **Save.** `INVITE_APP_URL`, where Stripe sends people back, is added in step 9 with the email
   secrets.
5. Optional: `STRIPE_API_VERSION` pins the API version both functions use (for example
   `2025-03-31.basil`). Without it they use the account's own version, which is fine.

These secrets live only in Supabase. Never in `.env`, the app, the build, GitHub or the deploy
workflow.

### 8. Apply migrations 0015 to 0021, and 0023

One at a time, in order:

1. Supabase dashboard → **SQL Editor** → **New query**.
2. Paste the whole of `supabase/migrations/0015_billing.sql`, select nothing, **Run**.
3. The last result should show `webhook_can_call` true, `others_cannot_call` true,
   `events_closed` true, `one_shape` true, `paused_ends_pro` true, `enforced` false.
4. **New query** again. Paste the whole of `supabase/migrations/0016_billing_notices.sql`,
   select nothing, **Run**. It switches on Supabase Cron (the `pg_cron` extension) if it
   isn't on, and schedules the "Pro ends" and "payment didn't go through" reminders every
   hour.
5. The last result should show `nobody_else_can_run` true, `once_key_unique` true,
   `members_cannot_write` true, `scheduled` true, `enforced` false.
6. **Integrations → Cron → Jobs** now lists `pemcora-billing-notices` (7 minutes past every
   hour) and `pemcora-cron-history-cleanup` (daily; keeps 30 days of run history). After the
   next hour, **History** beside the first shows a run that succeeded.
7. **New query** again. Paste the whole of `supabase/migrations/0017_notice_emails.sql`,
   select nothing, **Run**. It switches on `pg_net` (so the database can call a function),
   makes a random secret in Vault, and has Cron call `notify-admins` every 5 minutes to email
   new notices to owners and admins. Notices already there aren't emailed.
8. The last result should show `function_can_call` true, `others_cannot_call` true,
   `members_cannot_write` true, `scheduled` true, `secret_made` true, `notices_waiting` 0,
   `enforced` false. **Integrations → Cron → Jobs** now lists `pemcora-notify-admins` too.
   Until `notify-admins` is deployed (step 9) its runs fail; that's expected, and nothing is
   lost: the notices wait.
9. **New query** again. Paste the whole of `supabase/migrations/0018_retire_create_team.sql`,
   select nothing, **Run**. It retires the old way of making a team, which the app stopped
   using at B5: new teams no longer get AV unless they chose it.
10. The last result should show `create_team_retired` true, `no_av_fallback` true,
    `signup_open` true, `enforced` false. Then sign up a test account in the app: the new team
    has the pack it picked, and nothing else.
11. **New query** again. Paste the whole of `supabase/migrations/0019_visit_site.sql`, select
    nothing, **Run**. Each visit now keeps the address it was done at, so renaming a site
    can't turn an old visit into a report for somewhere else. Existing visits get their
    site's address as it is now.
12. The last result should show `every_visit_has_site` true, `kept_on_start` true,
    `members_cannot_change` true, `reports_copy_it` true, `lookup_closed` true, `enforced` false.
13. **New query** again. Paste the whole of `supabase/migrations/0020_observers.sql`, select
    nothing, **Run**. Every member there now keeps a seat; from now on a member either holds a
    seat (does field work) or is an observer (reads only), and it adds an hourly Cron job that
    matches seats to the plan.
14. The last result should show `everyone_seated` true, `writes_need_a_seat` true,
    `files_need_a_seat` true, `members_cannot_seat_themselves` true, `invites_say_seat` true,
    `tokens_hidden` true, `scheduled` true, `enforced` false. **Integrations → Cron → Jobs** now lists
    `pemcora-fit-seats` (37 minutes past every hour) too.
15. **New query** again. Paste the whole of
    `supabase/migrations/0021_free_teams_and_custom_list.sql`, select nothing, **Run**. Once the
    limits are on, a person can own one Free team per kind of work (AV, electrical), and the
    Custom List needs Pro.
16. The last result should show `trades_set` true, `free_since_kept` true, `owner_since_kept`
    true, `second_free_team_has_none` true, `counted_per_person` true, `custom_list_on_pro` true,
    `enforced` false.
17. **New query** again. Paste the whole of `supabase/migrations/0023_paused_subscription.sql`,
    select nothing, **Run**. A subscription paused in Stripe keeps Pro until the end of the month
    it paid for, whichever pause was used. (0022 is room photos,
    applied with its own pull request.)
18. The last result should show `webhook_can_call` true, `others_cannot_call` true, `one_shape`
    true, `pause_keeps_paid_month` true, `enforced` false.

All eight are safe to run again. Later files replace functions from earlier ones: 0015 and
0020 replace some of 0005's to 0008's, 0020 hides a column that 0007 grants (a check's reminder
token), 0021 replaces some of 0015's, 0018's and 0020's, 0022 replaces one of 0007's, and 0023
replaces one of 0015's. So if
you ever re-run any migration by itself, from 0005 on, run every one after it again too, in
order, up to 0023. Re-running 0006 alone, for example, stops invitations working and switches off
the paused, observer and one-Free-team rules until the ones after it are run. None changes
anything anyone sees: no team's plan moves until Stripe sends an event, and no reminder is added until a Pro
team cancels or its card is declined.

If `scheduled` says false, Cron couldn't be switched on from SQL: **Integrations → Cron →
Enable**, then run 0016, 0017 and 0020 again.

### 9. Deploy the three functions

First, give `notify-admins` the secret 0017 made, so it knows the calls are Cron's:

1. **SQL Editor → New query**, and run:

   ```sql
   select decrypted_secret from vault.decrypted_secrets where name = 'notify_admins_secret';
   ```

2. Copy the long value it shows. **Edge Functions → Secrets → Add new secret**: name
   `NOTIFY_ADMINS_SECRET`, value the one you copied. **Save**. It's there only so Cron's calls
   are let in; keep it out of everything else, like the other keys.
3. The email secrets. `notify-admins` sends through Resend, as `send-invite` and
   `deliver-report` do. Until these three are set, none of the three functions emails anything:
   invitations and sent reports fall back to a link to copy, and notices wait. Check **Edge
   Functions → Secrets** first; add whichever are missing:
   1. **Resend:** sign in at resend.com (the free plan is enough).
      - **To test now:** send from `onboarding@resend.dev`. Resend then delivers only to the
        address you signed up to Resend with, which is enough to see the test notice below if
        that's also your Pemcora email.
      - **Before going live:** **Domains → Add domain**, a domain you own; add the DNS records it
        shows at your domain provider, then **Verify**. Then any address on that domain can send.
   2. **API Keys → Create API key**, permission **Sending access**. Copy it: it starts `re_`.
   3. **Edge Functions → Secrets → Add new secret**, one at a time, then **Save**:
      - `RESEND_API_KEY`: the `re_…` key.
      - `INVITE_FROM`: `Pemcora <onboarding@resend.dev>` to test, or
        `Pemcora <noreply@your-domain>` once the domain is verified.
      - `INVITE_APP_URL`: `https://md-mrg.github.io/Pemcora/`, with a capital P (GitHub Pages
        addresses are case-sensitive, and `/pemcora/` is a 404) and the slash at the end. It's
        where Stripe sends people back, and the address the emails link to.
   4. While you're there, check that `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET` (step 7)
      are in the list too. Without them `billing` says billing isn't set up and the webhook
      refuses every event.

The Supabase CLI isn't installed, so through `npx`. Log in once (it opens a browser):

```bash
npx supabase@latest login
```

```bash
npx supabase@latest functions deploy stripe-webhook --no-verify-jwt --project-ref ygqcmlzanegqjmpbkbwc
```

```bash
npx supabase@latest functions deploy billing --project-ref ygqcmlzanegqjmpbkbwc
```

```bash
npx supabase@latest functions deploy notify-admins --no-verify-jwt --project-ref ygqcmlzanegqjmpbkbwc
```

`send-invite` changed too (E6f: an invitation can be for a seat or as an observer), so deploy
it again, as before (its login check stays on):

```bash
npx supabase@latest functions deploy send-invite --project-ref ygqcmlzanegqjmpbkbwc
```

`stripe-webhook` needs `--no-verify-jwt` because Stripe sends no Supabase login: Stripe's
signature is the check. `billing` keeps the login check: only a signed-in person reaches it,
and it then checks they're an owner or admin. `notify-admins` is called by Cron, not a person,
so it has `--no-verify-jwt` too: the secret is its check.

Within 5 minutes, **Integrations → Cron → Jobs → pemcora-notify-admins → History** shows runs
that succeed. To see an email, add a test notice for a team you own, in the SQL editor (its id is in
**Table Editor → teams**):

```sql
insert into public.team_notices (team_id, kind) values ('<the team id>', 'test');
```

Within 5 minutes its owners and admins get "A new notice for [team] on Pemcora", and the Teams
page lists it with **Dismiss**. Dismiss it when you've seen it.

### 10. Check it all

```bash
node scripts/stripe-setup.mjs --check
```

Paste the `sk_test_` key again. `--check` makes nothing. Every line should be a ✓, plus the
`?` lines for retries (step 5) and payment methods (step 1). A ✗ line says what's wrong and where to fix it; fix it and run
this again. A price that's wrong is never changed by the script: archive it in Stripe
(**Product catalogue** → the product → the price → **Archive**) and run step 3 again, which
makes it afresh.

## Testing in test mode

**Where to test from.** Stripe sends people back to `INVITE_APP_URL`, the live site. Until
Phase E is merged the live site has no billing screens, so test from this branch on your own
computer, which uses the same Supabase:

```bash
npm run dev
```

Open the address it prints and sign in with a test account that owns a team. After paying,
Stripe lands you on the live site: that's expected. Close that tab and go back to the local
one, where the plan has changed (reload if it hasn't yet). Once Phase E is live, the round trip
happens in one place.

**Test cards** (any future expiry date, any CVC, any name and postcode):

- `4242 4242 4242 4242` pays;
- `4000 0000 0000 9995` is declined at Checkout;
- `4000 0025 0000 3155` asks for 3-D Secure (Stripe shows a test page to approve or fail it);
- `4000 0000 0000 0341` is accepted, then declined on the next charge: for a declined
  renewal.

**The tests, in order:**

1. **Pro.** Settings → Plan and billing → **Upgrade to Pro**, card `4242…`. Back in the app:
   "You're on Pro." In Stripe: **Customers** has the payer, with
   a subscription for Pemcora Pro × the seats.
2. **A pack on Pro.** Settings → Plan and billing → add a pack. No Checkout this time: it's
   added to the subscription and charged at once (Stripe → the customer → **Invoices** has a
   new paid invoice for the rest of the month), and the app says so once the plan shows it.
3. **Seats.** Settings → Plan and billing → change the number of seats (built in E6f). More is
   charged at once, as above. Fewer than the people holding seats is refused until the owner
   takes seats away on the Teams page. **Manage billing** → the portal offers no seat change.
4. **A declined card at Checkout.** A second test team, card `…9995`: Checkout says it's
   declined, nothing changes in the app. Then **Cancel** on Checkout: the app says nothing was
   charged.
5. **Sign-up with an add-on.** Make a new team and pick an add-on: Checkout for one seat and
   the add-on, then the team has both.
6. **Cancel.** Manage billing → **Cancel subscription**. The app still shows Pro, with the date
   it ends. Then in Stripe, the subscription → **Actions → Cancel subscription →
   Immediately**, to see the end without waiting: the team moves to Free and its add-on packs
   go, with a notice.
7. **A declined renewal**, with a throwaway team on Pro:
   1. Manage billing → change the card to `4000 0000 0000 0341`.
   2. In Stripe: **Subscriptions** → that subscription → **Run simulation** in the banner.
   3. Move the time a month on, **Advance time**. The renewal fails: the team shows the
      past-due banner. (Stripe stamps its messages with the real time, not the simulated one,
      so the deadline is 7 days from today.) As the owner, the banner has **Update the card**: it
      opens the portal. As a member, it says an owner or admin can. To see a payment clear it,
      make `4242…` the default there: **Pay and save** pays the overdue invoice at once, and the
      banner goes.
   4. For the retries running out, the same team will do: make `…0341` the default again, check
      that the subscription's **Payment method** in Stripe says 0341 (refresh first: the page
      doesn't update by itself), and advance past the next renewal by 10 days. Stripe cancels
      the subscription on day 5, and the team moves to Free, its add-on packs removed.
   5. **Finish simulation** deletes that customer and subscription from the sandbox: only do
      it for a throwaway team.
8. **Adding with a declined card.** A team on Pro: Manage billing → change the card to
   `4000 0000 0000 0341` (it's accepted for saving), then add a pack, or a seat. The app says
   the card was declined, and nothing is added: no new item on the subscription in Stripe.
9. **Paused.** In Stripe, **Subscriptions** → the team's row → **⋯** → **Pause subscription** →
   the **pause collection** link → pause until you resume it. The app shows the team as Paused
   with the date Pro ends (E6f), and Pro carries on until then. Resume it in Stripe: active
   again. Then the same with **Pause subscription** itself (**Immediately**, **Don't credit**):
   the app should say exactly the same, with the same date (0023).
10. **Cards only.** On Checkout (test 1) and in the portal's **Add payment method**, only a
    card is offered (with Apple Pay or Google Pay on a device that has them), never a bank
    account or direct debit. If one shows, turn it off (step 1, item 5).

**Checking what happened:**

- **Is the webhook reachable, with the right secret?** Stripe → Webhooks → the endpoint →
  **Event deliveries**: each one should be 200. A 400 means the signing secret in Supabase
  isn't this endpoint's; a 500 means Stripe or the database said no (the reason is in
  Supabase → **Edge Functions → stripe-webhook → Logs**).
- **Twice:** open a delivered event and **Resend**. Expect 200, `duplicate` in the webhook's
  log, and nothing changing.
- **What landed:** in the SQL editor, the team's `subscriptions` row, its `team_packs`, and
  `stripe_events`.
- **Billing's refusals** (not an owner, already held, …) show in the app in plain words, and in
  Supabase → **Edge Functions → billing → Logs** in Stripe's own words.

## Before the Phase E pull request is merged

Merging deploys the app with its **Upgrade to Pro** button. While Supabase holds the sandbox's
keys, that button opens the sandbox's Checkout on the live site too: a real card is declined, but
anyone who types Stripe's public test card gets Pro for nothing.

1. Supabase → **Edge Functions → Secrets**: delete `STRIPE_SECRET_KEY` and
   `STRIPE_WEBHOOK_SECRET`. The app then says "Paying for Pro isn't open yet." until the live
   ones go in (going live, step 5). The sandbox's webhook deliveries fail meanwhile, which is
   harmless. To test in the sandbox again, put its two back for as long as that takes.
2. Delete the test teams (**Billing test 1** to **3**). Two of them hold a sandbox customer, which
   the live key can't open. The app has no button for deleting a team, so in the **SQL Editor**:

   ```sql
   delete from public.teams where name in ('Billing test 1', 'Billing test 2', 'Billing test 3')
   returning name;
   ```

   Everything in them goes too, for good; on 29 December they held no clients, visits or files.
   This should then list nothing:

   ```sql
   select t.name, s.stripe_customer_id, s.stripe_subscription_id
     from public.subscriptions s join public.teams t on t.id = s.team_id
    where s.stripe_customer_id is not null or s.stripe_subscription_id is not null;
   ```

   To check observers once the limits are on, invite a second account as an observer to the team
   that makes the real purchase (going live, step 7), before refunding it.

## Going live (E6)

1. Activate the Stripe account for live payments (bank account, identity).
2. Make the products and prices in live mode with the same script and the live secret key:
   `node scripts/stripe-setup.mjs --live` (same lookup keys, so the code needs nothing).
   With a live key it leaves out every pack still marked `proposed` in `src/data/packs`, with a
   `–` line for each: `billing` sells whatever has a price, so a pack an electrician hasn't
   checked mustn't have one. Check first that `git status` shows no change to those files (the
   test run turned one on locally). Once a pack is checked and its mark is off, run it again.
3. Steps 1, 4, 5 and 6 of the setup again in live mode: business details and ABN, the portal,
   the retries, and the webhook endpoint (it has its own signing secret).
4. For the functions, a **restricted key** (`rk_live_`) with only what they use is safer than
   the full secret key: Prices read, Products read, Customers write, Checkout Sessions write,
   Customer portal write, Subscriptions write. Check the first live payment in the functions'
   logs; a missing permission shows there by name.
5. Replace both Supabase secrets with the live ones (the `rk_live_…` key, and the live
   `whsec_…`). From then on test mode no longer works on the live site.
6. `node scripts/stripe-setup.mjs --check --live`, with the full live secret key (the script
   reads settings the restricted key can't), until every line is a ✓.
7. One real purchase with your own card, then refund it.
8. After the separate security review (plan 0.1) and with your go-ahead:
   `update public.app_settings set enforce_limits = true;`

## What stays off until E6

`app_settings.enforce_limits` stays `false`. Until then the database counts but refuses
nothing: Free teams aren't limited, so nobody needs to pay. Paying in test mode still makes a
team Pro, which is how the whole loop gets tested before the limits matter.

## Who does what

| Claude builds | M.D. does |
|---|---|
| E1a: migration 0015 and its SQL tests (done) | Applies 0015 in the SQL editor |
| E1b: `stripe-webhook` | Stripe account, portal, retries, webhook endpoint (setup steps 1, 2, 4–6) |
| E1c: `billing` | The two secrets in Supabase |
| E1d: the app | Deploys both functions |
| E1e: the setup script and click-by-click steps | Runs the script (steps 3 and 10), then tests with test cards |
| E3, E4a: migration 0016, "Pro ends" and "payment didn't go through" notices every hour | Applies 0016 in the SQL editor (setup step 8) |
| E4b: "Update the card" on the banner | Tests it with card `4000 0000 0000 0341` (testing, step 7) |
| E5: notices emailed every 5 minutes (0017, `notify-admins`), and listed on the Teams page | Applies 0017, sets `NOTIFY_ADMINS_SECRET`, deploys `notify-admins` (setup steps 8 and 9) |
| E6c, E6d: the review's fixes (0015, 0016, 0019 changed; `stripe-webhook` and `billing` changed) | The portal with **Update quantities** off (setup step 4); tests 8 and 9 |

## Known limits

- **A declined card ends on day 5, not day 7** (M.D.'s choice of retries, 16 November). The
  banner says to update the card within 7 days, and owners and admins get the reminders of
  day 0 and day 3, but Stripe's last retry is on day 5 and, when it fails, Stripe cancels the
  subscription. The team is then Free (the database's 7 days only ever ends Pro earlier, never
  later), the banner goes, and the day-6 reminder never sends. A new card put in before then
  with the portal's **Pay and save** is charged at once and Pro carries on. To give the full 7 days, set the retries to 1,
  5 and 1 days (days 1, 6 and 7).
- Between day 7 of a declined card and Stripe's next event, the team is Free and its add-on
  rows are still there, but no visit can start under one (E6c); the next event removes them.
- A second subscription paid by mistake (two tabs) is charged by Stripe but ignored by
  Pemcora. Refund and cancel it in Stripe; the query above shows it.
- `billing` caps calls that reach Stripe at 10 a minute per team and 30 a minute per login,
  and keeps the price list for 5 minutes. Each running copy of the function counts on its own,
  so the caps are rough, which is enough to stop one account's loop.

## Questions for M.D.

1. **GST:** answered (9 November): not registered. See "Products and prices".
2. **Comped teams and packs:** can a comped team (your own) buy a $15 pack without paying for
   Pro seats? Built as suggested in E1c: yes, since it already has Pro. Say if not.
3. **Adding a pack mid-month to a team on Pro:** answered (11 November, after the pre-E6
   review): charged straight away, pro rata, and only if the card pays; seats the same. Built
   in E6d.
