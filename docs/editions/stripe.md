# Stripe in Pemcora: how billing works

**Status (9 November 2026).** E1a is built: migration `supabase/migrations/0015_billing.sql`
with `apply_billing()`, tested locally, **not applied yet**. E1b is built:
`supabase/functions/stripe-webhook`, tested in Node, **not deployed yet**. E1c is built:
`supabase/functions/billing`, tested in Node, **not deployed yet**. E1d is built: the app's
upgrade sheet, "Plan and billing" in Settings, add-on prices at sign-up, and coming back from
Stripe. E1e (the full setup steps) comes next. This page is kept up to
date as each one lands. Nothing here is switched on: `app_settings.enforce_limits` stays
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

## Changing things later: the customer portal

"Manage billing" (owners and admins) calls `billing`, which asks Stripe for a portal page for
the team's customer. There they can:

- update the card;
- change the number of seats;
- cancel, which always takes effect at the end of the paid month;
- see and download invoices.

Each change sends `customer.subscription.updated`, and the webhook applies it as above.

## When a card is declined

1. A monthly payment fails. Stripe sends `invoice.payment_failed`, and the subscription's
   status becomes `past_due`.
2. `apply_billing()` marks the team past due from the time of the failed payment
   (`past_due_since`). The database never moves that date later, however many times Stripe
   says it's still past due.
3. The team stays Pro for 7 days from then. Everyone in the team sees the banner with the
   deadline; owners and admins get a link to update the card (E4) and emails on days 0, 3
   and 6 (E4).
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
   (built in B4); admins get emails 7 days and 1 day before (E3). If they change their mind
   before then, the date is cleared.
3. On the day, Stripe ends it and sends `customer.subscription.deleted`.
4. `apply_billing()` puts the team on Free and removes its add-on packs, with a notice
   (E2). It never touches members, photos, visits, sites or the starter pack. Visits still
   open stay editable (D4). Extra members stay, but nobody new can join.
5. The database already stops treating the team as Pro at `cancel_at`, even before that last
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
anything else (`canceled`, `unpaid`, `incomplete`, `incomplete_expired`, `paused`, or a status
Stripe adds later) is Free. A subscription with no Pro seats in it is Free too, since add-ons
need Pro (D2) and empty seats would mean unlimited.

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

These are the outline. E1e turns them into click-by-click steps. Everything starts in
**test mode** (the "Test mode" switch in Stripe), where no real money moves.

1. **Stripe account.** Australia, currency AUD. Business name, ABN and support email in
   Settings → Business. Stay in test mode.
2. **Products and prices.** The five above, each a recurring monthly price in AUD, tax
   behaviour "inclusive", with its lookup key.
3. **Customer portal** (Settings → Billing → Customer portal):
   - customers can update their payment method and see invoices;
   - customers can cancel, **at the end of the billing period**;
   - customers can change the **quantity** of Pemcora Pro only (seats), not switch products;
   - your terms and privacy links.
4. **Retries when a card is declined** (Settings → Billing → Revenue recovery):
   - Smart Retries, finishing within **1 week**;
   - when all retries fail: **cancel the subscription**;
   - Stripe's own "payment failed" email to the customer, with a link to update the card:
     on (recommended; E4 adds Pemcora's own emails to admins).
5. **Webhook endpoint** (Developers → Webhooks → Add endpoint):
   - URL: `https://ygqcmlzanegqjmpbkbwc.supabase.co/functions/v1/stripe-webhook`
   - events: `checkout.session.completed`, `customer.subscription.created`,
     `customer.subscription.updated`, `customer.subscription.deleted`,
     `invoice.payment_failed`, `invoice.paid`
   - note the API version it shows. The webhook reads both the older and the newer shape of
     a subscription and an invoice, so any recent version works; to pin one, set it as the
     function secret `STRIPE_API_VERSION` (for example `2025-03-31.basil`);
   - copy its **signing secret** (starts `whsec_`).
6. **Secret key** (Developers → API keys): the secret key (starts `sk_test_`), or a
   restricted key with only what the functions need (E1e lists the permissions).
7. **The two secrets in Supabase** (Dashboard → Edge Functions → Secrets):
   - `STRIPE_SECRET_KEY` = the key from step 6;
   - `STRIPE_WEBHOOK_SECRET` = the signing secret from step 5.

   Never in `.env`, the app, the build, GitHub or the deploy workflow.
8. **Apply 0015** in the SQL editor (select nothing first). Expected: `webhook_can_call` true,
   `others_cannot_call` true, `events_closed` true, `enforced` false.
9. **Deploy the two functions** once E1b and E1c are built (the CLI isn't installed, so
   through `npx`; log in once first):

   ```bash
   npx supabase@latest login
   ```

   ```bash
   npx supabase@latest functions deploy stripe-webhook --no-verify-jwt --project-ref ygqcmlzanegqjmpbkbwc
   ```

   ```bash
   npx supabase@latest functions deploy billing --project-ref ygqcmlzanegqjmpbkbwc
   ```

   `stripe-webhook` needs `--no-verify-jwt` because Stripe sends no Supabase login: Stripe's
   signature is the check. `billing` keeps the login check: only a signed-in person reaches
   it, and it then checks they're an owner or admin.

## Testing in test mode

- **Test cards** (any future expiry date, any CVC):
  - `4242 4242 4242 4242` pays;
  - `4000 0000 0000 9995` is declined at Checkout;
  - `4000 0025 0000 3155` asks for 3-D Secure;
  - `4000 0000 0000 0341` is accepted, then declined on the next charge: for a declined
    renewal.
- **A declined renewal or a month passing:** Stripe's test clocks move a test customer's time
  forward. E1e has the exact steps.
- **Is the webhook reachable and is the signature right?** Webhooks → the endpoint → "Send
  test event". Stripe's sample event names no team, so expect a 200 answer and an
  `unknown_team` row in `stripe_events`. The Stripe CLI's `stripe trigger` does the same.
- **Twice:** open a real event in Stripe and resend it. Expect `duplicate` in the webhook's
  log, and nothing changing.
- **What landed:** in the SQL editor, the team's `subscriptions` row, its `team_packs`, and
  `stripe_events`. Each delivery's answer shows in Stripe (Webhooks → the endpoint) and in
  Supabase (Edge Functions → `stripe-webhook` → Logs).

## Going live (E6)

1. Activate the Stripe account for live payments (bank account, identity).
2. Make the same five products and prices in live mode, with the same lookup keys (Stripe can
   copy products from test mode).
3. Set the portal and retry settings in live mode too.
4. Add the same webhook endpoint in live mode; it has its own signing secret.
5. Replace both Supabase secrets with the live ones (`sk_live_…` or `rk_live_…`, and the live
   `whsec_…`). From then on test mode no longer works on the live site.
6. One real purchase with your own card, then refund it.
7. After the separate security review (plan 0.1) and with your go-ahead:
   `update public.app_settings set enforce_limits = true;`

## What stays off until E6

`app_settings.enforce_limits` stays `false`. Until then the database counts but refuses
nothing: Free teams aren't limited, so nobody needs to pay. Paying in test mode still makes a
team Pro, which is how the whole loop gets tested before the limits matter.

## Who does what

| Claude builds | M.D. does |
|---|---|
| E1a: migration 0015 and its SQL tests (done) | Applies 0015 in the SQL editor |
| E1b: `stripe-webhook` | Stripe account, products and prices, portal, retries, webhook endpoint |
| E1c: `billing` | The two secrets in Supabase |
| E1d: the app | Deploys both functions |
| E1e: the click-by-click setup | Tests in test mode, with test cards |
| E2–E5: notices, banners' links, emails | Goes live at E6 |

## Known limits

- Between day 7 of a declined card and Stripe ending the subscription, the team is Free but
  still holds its add-on packs: the database removes them when Stripe says the subscription
  has ended. With retries set to finish within 7 days, that's hours.
- A second subscription paid by mistake (two tabs) is charged by Stripe but ignored by
  Pemcora. Refund and cancel it in Stripe; the query above shows it.

## Questions for M.D.

1. **GST:** answered (9 November): not registered. See "Products and prices".
2. **Comped teams and packs:** can a comped team (your own) buy a $15 pack without paying for
   Pro seats? Built as suggested in E1c: yes, since it already has Pro. Say if not.
3. **Adding a pack mid-month to a team on Pro:** charged pro rata on the next invoice
   (Stripe's default), or straight away? Built as suggested in E1c: on the next invoice. Say if
   not.
