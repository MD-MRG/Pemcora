# Stripe and domain: what M.D. has set up (15 November 2026)

**What this is.** A record of what M.D. has done by hand in the Stripe Dashboard and at the
domain registrar, written at the end of a claude.ai session. It is the starting point for the
next Claude Code session, which continues the Stripe setup from **Part 3 (the sandbox)**.

**Read with.** `docs/editions/stripe.md` is the source of truth for how billing works and for
the setup steps; its script `scripts/stripe-setup.mjs` makes the products and prices. This file
only records the Dashboard and domain state. Where the two differ, `stripe.md` wins on code and
setup steps, and this file wins on what is actually set in the Dashboard today. The differences
are listed in section 4; settle them with M.D., don't change either side silently.

Nothing here is a secret. Keys, signing secrets and bank details are never written down here.

---

## 1. Stripe account

| Item | State |
|---|---|
| Account | **Pemcora**, country Australia, AUD, time zone Sydney |
| Business type | **Individual / Sole trader**; M.D. is listed as account representative and executive |
| Legal name and address | Entered as on M.D.'s ABN record |
| Business verification | Submitted 15 Nov 2026. Website given as `https://pemcora.au`, which isn't built yet, so Stripe may ask again (section 3) |
| Industry / description | Software. Description: cloud SaaS for Australian AV integrators and electricians to run maintenance, commissioning and compliance inspections and send reports to landlords and property managers; free plan plus Pro billed monthly per user with add-on packs; no physical goods |
| Public details | Public name **Pemcora**; support email is M.D.'s **personal** email for now (switch to `support@pemcora.au` before go-live) |
| Statement descriptor | `PEMCORA`, shortened descriptor `PEMCORA` |
| Stripe profile handle | `@pemcora` |
| Fraud protection | **Radar Lite** (included, no per-transaction fee) |
| Stripe Tax at activation | Skipped. Not registered for GST (as in `stripe.md`, 9 Nov) |
| Climate | Skipped |
| Live publishable key | Exists (`pk_live_…`). **No live secret key created**, on purpose |

## 2. Settings done in live mode (guide Parts 1 and 2)

All of these were set in **live** mode, before the working sandbox exists, so a new sandbox made
with **Copy live account to sandbox** picks them up (see section 5). M.D. double-checked and confirmed every
item below on 15 Nov 2026.

### Branding
- Icon: `branding/pemcora-stripe-icon-512.png` (in this repo), a 512 px PNG made from
  `public/favicon.svg`. No wordmark logo yet.
- Brand colour `#1b3a5c` (navy), accent `#c8a24a` (gold), from the app.

### Payment methods (Settings → Payments → Payment methods)
- On: **Cards, Apple Pay, Google Pay**. Link left at its default.
- Off: Pay by Bank, BECS Direct Debit, PayTo, Afterpay, Klarna and every other non-card method.

### Revenue recovery → Retries (subscriptions)
- **Custom retries**, not Smart Retries. Stripe's Dashboard only offers odd gaps (1, 3, 5 …
  days). Recommended and expected: **1, 3, 1 days after the previous attempt = attempts on days
  1, 4 and 5** (confirmed by M.D.).
- When the first renewal attempt fails: **leave the subscription past-due**.
- If all retries for a payment fail: **cancel the subscription**.
- Invoice status after all retries fail: leave the invoice past-due.
- Local payment method retries (Bacs, SEPA, AU BECS): left as is; those methods are off.

### Settings → Billing → Subscriptions and emails
| Setting | State |
|---|---|
| Reminder 7 days before a trial ends | Off (no trial) |
| Emails about upcoming renewals | Off (monthly only) |
| Emails about expiring cards | **On** |
| Emails when card payments fail | **On** |
| Emails when bank debit payments fail | Off |
| Payment method updates | **Link to a Stripe-hosted page** |
| Subscription management link in emails | **On, Stripe customer portal** |
| Upcoming renewal events | 7 days (default; no email goes with it) |
| Request 3D Secure for Billing payments matching Radar rules | Off |
| Send a Stripe-hosted link to confirm payments when required | **On** (and its reminders, if offered) |
| If a recurring payment is incomplete for … | **7 days → cancel the subscription** |
| Invoice status if a payment is incomplete for … | 7 days, leave the invoice as-is |
| If a dispute is opened | Leave the subscription past-due (default) |
| Credit proration deferral (preview) | Never deferred (default) |
| Invoices sent to customers (manual-pay invoices) | Defaults: finalized invoices and credit notes on, reminders off |

### Settings → Business → Customer emails
- Successful payments (receipts) and Refunds: on.

### Settings → Billing → Customer portal
- Payment methods: on. Invoice history: on.
- Cancel subscription: on, **at the end of the billing period**; cancellation reasons on.
- Update quantities, Switch plan, Pause: **off** (matches `stripe.md` step 4 and E6d).
- Portal header: "Manage your Pemcora billing" or Stripe's default.
- Terms of service and privacy links: **not set** (no pages yet).
- Redirect link: **empty** (no billing page address yet; fill in once known).
- Custom domain: none (`billing.stripe.com`).

### Settings → Payments → Checkout: Limit customers to one subscription
- **Off for now.** Can be turned on later with "redirect to your website" pointing at the app's
  "Plan and billing" page; it would close the "second subscription paid by mistake" known limit
  in `stripe.md`. Ask M.D. before relying on it.

### Settings → Billing → Invoices
- One-off invoice retries: defaults, untouched (subscriptions use Revenue recovery above).
- ABN as the default tax ID and the invoice footer: done.

### Settings → Tax (guide 2.7)
- Done: head office address, preset tax code
  `txcd_10103001` (SaaS, business use), include tax in prices **Inclusive**, no registration.
  Consistent with `stripe.md` "Products and prices".

## 3. Domain: pemcora.au

| Item | State |
|---|---|
| Domain | **pemcora.au**, registered 15 Nov 2026 at **Crazy Domains**, 2 years, expires **15 Nov 2028** |
| Auto-renew | On |
| Domain lock | On |
| DNS | Crazy Domains free DNS. Status was "Pending" just after registration |
| Current records | Two A records, `pemcora.au` and `www.pemcora.au` → `27.124.125.171` (Crazy Domains parking). Replace them when the website goes up. Don't change the name servers |
| Email | **No email yet.** Crazy Domains only offers forwarding with paid Premium DNS, so M.D. chose to wait. Plan: a free forwarding service (for example ImprovMX: two MX records and a TXT record added in Crazy Domains → DNS Settings → Add record) for `support@pemcora.au` before go-live |
| Other names | `pemcora.com` is taken (parked for sale on Sedo). `pemcora.com.au` needs Pemcora registered as a business name first; consider it later |
| Business name | "Pemcora" is **not yet registered with ASIC**. A sole trader trading under a name other than their own must register it; do that once the trademark check is done, before go-live |

### The website Stripe needs
Stripe checks the business website before it fully activates payments. It must load without a
password and show: the business name, what Pemcora sells (Free and Pro, the add-on packs),
customer support contact, a refund and dispute policy, the cancellation policy (Pro until the
end of the paid period), and Terms and Privacy pages (drafts for M.D. to review).

**Decision needed before building it.** The app already deploys to GitHub Pages from this
repo's `main` branch (at `/Pemcora/`, see `INVITE_APP_URL`). A custom domain on this repo's
Pages site would move the **app** to `pemcora.au`, changing every link and redirect. Options:
1. a separate small repo for the public site at `pemcora.au`, the app staying where it is;
2. the app at `pemcora.au` (or `app.pemcora.au`) and the public pages inside it, updating
   `INVITE_APP_URL`, Supabase auth redirect URLs and Stripe return URLs.
Ask M.D.; option 1 changes nothing that already works. Then give M.D. the exact DNS records to
add at Crazy Domains.

## 4. Where the Dashboard differs from `stripe.md`

| Topic | `stripe.md` says | Set in the Dashboard | Suggested |
|---|---|---|---|
| Retries | Custom retries 1, 3, 1 days (days 1, 4, 5), since 16 Nov | Same | **Settled 16 Nov:** M.D. kept the Dashboard's setting, and `stripe.md` step 5 and Known limits were changed to match (f3ade21). A card that never pays ends Pro on day 5 |
| Where setup happens | Test mode or sandbox first, then repeat in live | Account-wide settings done in **live** first, so a new sandbox copies them | Fine, but the copy is partial: check every setting by eye (section 5) |
| Products and prices | Made by `scripts/stripe-setup.mjs` (A$29 Pro per seat, A$15 per pack) | Made by the script in the sandbox, 9 Dec | Matches. The claude.ai guide's Part 4 (by hand, placeholder prices) is superseded |
| Webhook events | Six events | The six, in the sandbox, 9 Dec | Matches. `invoice.payment_action_required` left out: the webhook doesn't handle it |
| Secret names | `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` | Set in Supabase from the sandbox, 9 Dec | Matches. The guide's `STRIPE_WEBHOOK_SIGNING_SECRET` is superseded |
| Which Supabase project the sandbox writes to | The one Pemcora project (limits are off until E6) | The one Pemcora project | **Settled 9 Dec:** M.D. set the sandbox's secrets there, as `stripe.md` says. Test with throwaway teams: a team made Pro in the sandbox stays in the live data |
| Failed-payment emails | Stripe's email plus Pemcora's own (E4) | Stripe's email on | Matches |
| Portal | Card, invoices, cancel at period end; no seat changes | Same | Matches |
| GST | Not registered; prices tax-inclusive; no Stripe Tax | Same | Matches |

## 5. Next: Part 3 onwards (in Claude Code)

**Since 15 November.** `stripe.md` steps 8 and 9 were already done: migrations 0015 to 0021
are applied to the live project, and `stripe-webhook`, `billing`, `notify-admins` and
`send-invite` are deployed. A read-only check on 9 December confirmed this, with
`enforce_limits` still false and no Stripe event received yet. The step 7 secrets
(`STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`) were not in Supabase on 15 November.

**Items 1 to 3 done on 9 December.**
- Sandbox **Pemcora development** made with the live account copied in; the old **Pemcora
  sandbox** (`acct_1UaezD0nT6wOwrdD`, made 14 Nov, Stripe's default branding) checked empty
  and deleted. **Test mode** is Stripe's built-in one, listed with the sandboxes; it was left
  alone.
- The copy missed several settings; M.D. corrected them by hand: the brand colours, the
  retries, "if a recurring payment is incomplete for" (15 days → 7, cancel), the invoice tax
  ID (default → AU ABN) and the tax head office address (never copied). "Invoice status if a
  payment is incomplete for" was 15 days, leave as-is; 7 was advised to match live, though
  with "leave as-is" the number changes nothing. The icon, payment methods, failed-payment
  emails and customer portal came across right; the portal was saved once.
- `stripe.md` steps 2, 3, 6, 7 and 10: products and prices made by the script; webhook
  endpoint **Pemcora billing** (Snapshot, the six events) to the `stripe-webhook` URL;
  `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET` set in Supabase from this sandbox;
  `INVITE_APP_URL` checked by its digest (`3aa9a9ed…` = `https://md-mrg.github.io/Pemcora/`).
  `--check`: every line ✓, plus the two `?` lines (retries, payment methods) checked by eye.
- Next: `stripe.md` "Testing in test mode", tests 1 to 10, from the branch with `npm run dev`.

**Test run, started 9 December** (`stripe.md` "Testing in test mode").
- At first the app said "Paying for Pro isn't open yet": `billing` logged `STRIPE_SECRET_KEY
  is not set`, because the step 7 secrets hadn't been saved. M.D. added both; `billing` has
  answered 200 since.
- Test teams: the teams M.D.'s accounts already had are comped Pro or share one name, so the
  tests use new throwaway teams called **Billing test 1**, 2 and so on.
- **Test 1 (Pro) passed** on Billing test 1: Pro, 1 seat, a Stripe customer and subscription,
  `checkout.session.completed`, `customer.subscription.created` and `invoice.paid` applied,
  webhook 200.
- **No add-on is on sale yet.** The three electrical packs are `proposed` (an electrician
  hasn't checked them), so the app offers none and the pack tests (2, 5, the pack half of 8,
  and 6's "add-ons go") can't run as written. M.D. chose a local-only switch: for those tests,
  `proposed: false` in `src/data/packs/vic_rental.js` in the working copy, **never committed**,
  and put back after each sitting. It was put back on 9 December.
- **Test 2 (a pack on Pro) passed**, with the switch: no Checkout, "Victorian rental safety
  checks added.", `vic_rental` held as an add-on, `invoice.paid` and
  `customer.subscription.updated` applied, webhook 200.
- **Found, and settled 29 December:** `billing` sells any pack that has a Stripe price, and the
  script made prices for all four, the three proposed packs included. The app never offers them,
  but a hand-made request could buy one and get an unchecked list. M.D. chose to leave them out of
  live Stripe: with a live key the script makes no price for a proposed pack, and reports one
  that's on sale. The sandbox keeps all four, for testing.
- **Test 3 (seats) passed** on Billing test 1, 10 December:
  - 1 → 2 seats: no Checkout, "The team has 2 seats now.", `customer.subscription.updated` and
    `invoice.paid` applied. The extra seat was prorated: A$28.50, added about 12½ hours into a
    31-day month.
  - A second person: a new test account (a `+` address of M.D.'s own email) made from the
    invite link joined with a seat, "2 of 2 held". A new account is put in the team as it's made, so
    it isn't asked "Join …?"; only an existing account is.
  - 2 → 1: the owner was asked who becomes an observer and picked the second account; "The team
    has 1 seat now.", the second account `has_seat` false, `customer.subscription.updated`
    applied, nothing charged (the unused part is a credit on the next invoice).
  - The portal offers no quantity change and no plan switch; cancelling is there; the invoice
    history lists all three invoices.
  - **Still to check after the switch:** with limits off everyone can work, so the second
    account doesn't act as an observer yet. Once `enforce_limits` is on, it should be read-only
    in Billing test 1 with the observer line.
- **Test 10 (cards only) passed:** only a card at Checkout and in the portal's Add payment
  method. Apple Pay and Google Pay didn't show on Edge on Windows, which doesn't support them;
  they appear on Apple devices in Safari and in Chrome with a saved Google card.
- The portal's way back to Pemcora is the **Pemcora logo at the top left**; it goes to the live
  site.
- **Test 4 (a declined card at Checkout) passed** on Billing test 2, 28 December: card `…9995`
  said insufficient funds, the app said "Checkout was cancelled. Nothing was charged.", and the
  team is still Free with no Stripe customer, subscription or event. Stripe lands on the live
  site with `?billing=cancelled` or `?billing=done`; to see what the local app says, change the
  start of that address to `http://localhost:5173/`.
- **Found and fixed before test 5:** a team made on the Teams page and sent to Checkout wasn't
  the team the app opened on afterwards, so the app waited for Pro on the old team ("Your payment
  is being confirmed") or said an already-Pro team was on Pro. The app now opens on the team that
  was being paid for.
- **Test 5 (sign-up with an add-on) passed** on Billing test 3, 28 December, made while working in
  Billing test 2: Pro with 1 seat, AV as the starter pack and the Victorian pack as an add-on;
  three events applied, the webhook answered 200. Back from Checkout the app opened on Billing
  test 3 and said "You're on Pro.", so the fix above works for real.
- **Test 6 (cancelling) passed** on Billing test 1, 28 December:
  - Cancelled in the portal: the app said "Pro ends on 9 January." and the team kept Pro, its seat
    and the Victorian pack; two `customer.subscription.updated` events applied.
  - Then ended at once in Stripe: the banner went and the team is on Free, with the Victorian
    pack removed and AV kept; `customer.subscription.deleted` applied, webhook 200, and a
    `packs_removed` notice made for the team.
- If Stripe shows no subscriptions, look at the top left: they're in the **Pemcora development**
  sandbox, not in **Test mode**, which is a separate, empty place.
- **Test 9 (paused) passed** on Billing test 3, 28 December, with **pause collection**: the app
  said "Billing for Pro is paused. Pro ends on 28 January unless it's resumed.", still "Pro, 1
  seat.", both packs kept. Resumed: the banner went, active as before.
- **Found with the other pause:** the ⋯ menu offers only **Pause subscription**; pause collection is
  a link inside its window. Pause subscription itself moved the period's end from 28 January to
  the moment of the pause, so the team dropped to Free at once and lost the Victorian pack. That's
  against the rule (Pro until the end of the paid month). Fixed by migration **0023** (E6k), which
  M.D. applied the same day; its check was all as expected.
- **Pause subscription, after 0023, passed:** resumed (billing date kept at 28 January, nothing
  charged, the Victorian pack back by itself), then paused the same way again: "Pro ends on 28
  January unless it's resumed.", still Pro with 1 seat and both packs, no new notice.
- **Test 8 (adding with a declined card) passed** on Billing test 3, 29 December, with a seat: card
  `…0341` saved as the default, then 1 → 2 seats said the card was declined. `billing` logged
  Stripe's 402, no event followed, still 1 seat, active, nothing overdue. The pack half wasn't
  tried: it goes through the same "charge now or add nothing" rule.
- **Test 7 (a declined renewal) passed** on Billing test 3, 29 December, all in one simulation:
  - Renewal on 28 January declined: the past-due banner with **Update the card**, still Pro with both
    packs. A second failure didn't move the deadline. The "payment didn't go through" notice was
    made and emailed.
  - **Pay and save** in the portal, with `…4242`: paid at once, banner gone, paid to 28 February.
  - Card `…0341` again and the clock moved to 10 March: Stripe cancelled on 6 March, after the last
    retry (days 1, 4 and 5, as chosen on 16 November). Free, the Victorian pack removed with a
    notice. The last `invoice.payment_failed` arrived after the cancellation and was kept as
    `older`, changing nothing, as designed.
  - Not seen by hand: the banner as a member who can't manage billing (`tests/billing-app.mjs`
    covers it).
- **All ten tests have passed**, and `main` (room photos) is merged into the branch, every suite
  passing. Next: the Phase E pull request, and before it's merged, the sandbox's two secrets out of
  Supabase (`stripe.md`, "Before the Phase E pull request is merged"); then `stripe.md`'s going live, with the limits switched on last.

1. **New sandbox.** The sandbox M.D. made on 14 Nov was created before the live settings, so it
   lacks them. Create a new one, **Pemcora development**, with **Copy live account to sandbox**
   on and the API version inherited, then delete the old one (Manage sandboxes → ⋯ → Delete;
   permanent, so only if nothing is in it). Re-enter the tax head office address (never copied).
2. Spot-check the copied settings in the sandbox against section 2.
3. Continue with `stripe.md` "What you set up by hand", in the sandbox: step 2 (test key),
   step 3 (the script), step 6 (webhook), step 7 (Supabase secrets), then step 10 (the
   check). Steps 8 and 9 are done (above).
4. Stripe connection for Claude Code (optional): `stripe agent setup`, or
   `claude mcp add --transport http stripe https://mcp.stripe.com/` then `/mcp`, granting the
   **sandbox only**. Turn live access off under Settings → MCP and CLI access.
5. Website and email (section 3), then swap the Stripe support email to `support@pemcora.au`.

## 6. Where the session's other material is

- claude.ai project "Project Creator": `claude/pemcora-stripe-setup.md` (the first handoff,
  now superseded by `stripe.md` and this file) and the doc "Pemcora — Stripe setup guide
  (sandbox first, then live)", the click-by-click guide M.D. followed for Parts 1 and 2.
