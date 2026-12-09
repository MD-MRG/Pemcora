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
| Where setup happens | Test mode or sandbox first, then repeat in live | Account-wide settings done in **live** first, so a new sandbox copies them | Fine; the sandbox steps are now shorter (section 5) |
| Products and prices | Made by `scripts/stripe-setup.mjs` (A$29 Pro per seat, A$15 per pack) | None made yet | Use the script in the sandbox. The claude.ai guide's Part 4 (by hand, placeholder prices) is superseded |
| Webhook events | Six events | None yet | Use the six in `stripe.md`. The claude.ai guide also listed `invoice.payment_action_required`; add it only if the webhook handles it |
| Secret names | `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` | None yet | Use `stripe.md`'s names. The guide's `STRIPE_WEBHOOK_SIGNING_SECRET` is superseded |
| Which Supabase project the sandbox writes to | The one Pemcora project (limits are off until E6) | — | The guide suggested a separate staging project. Ask M.D. which; `stripe.md`'s way works because `enforce_limits` is off |
| Failed-payment emails | Stripe's email plus Pemcora's own (E4) | Stripe's email on | Matches |
| Portal | Card, invoices, cancel at period end; no seat changes | Same | Matches |
| GST | Not registered; prices tax-inclusive; no Stripe Tax | Same | Matches |

## 5. Next: Part 3 onwards (in Claude Code)

**Since 15 November.** `stripe.md` steps 8 and 9 were already done: migrations 0015 to 0021
are applied to the live project, and `stripe-webhook`, `billing`, `notify-admins` and
`send-invite` are deployed. A read-only check on 9 December confirmed this, with
`enforce_limits` still false and no Stripe event received yet. The step 7 secrets
(`STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`) were not in Supabase on 15 November. Part 3
stopped at item 1 below, creating the sandbox.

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
