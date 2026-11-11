# SQL-level checks for 0006 to 0019

`run_tests.py` builds a throwaway database from the real `supabase/migrations/0001–0005`,
makes a team the way the app used to, applies `0006` to `0019` twice (re-run
safety), then drives every gate, policy and RPC as real signed-in roles with RLS on.
661 checks: grandfathering, the enforcement switch, packs, the monthly allowance,
seats and invites, the column lock on `teams`, the re-check clock, photo gating,
storage folders, and the whole report delivery → claim → auto-file loop. Then
the build plan's Phase A rules: a second device joining an open visit, visit
dates and the one-time import window, the 7-day payment grace and `cancel_at`,
the catalogue and no silent AV, seat races and notices, regular intervals, the
Due list, reminder switches and opt-outs, hand-entered checks, report link
expiry and "Send again", and the sign-off on a delivered report. Last, one block
per finding of the pre-A4 security review (F1–F11, including two races run on
two connections) and per review note that was decided (reopened visits, the
grace clock, sign-off stamps, emailed opt-outs, starter swaps, deleted landlord
accounts), then step A3b: the re-checks' R1–R7 and S1–S3, and the cases found checking them,
and step B5: every row of the starter table in 2.3, who can delete a report record, and what a
signed-out caller can reach.
The R6 and R7 blocks re-run the drafts, so they stay last, and B5 checks again after them that
re-running 0006 and 0007 by themselves doesn't undo 0008. Last, step C4: `due_opt_outs()` for
the team's own members only, including a check made again with the contact's email blank, and
0009 re-run after everything else. Then step C5: `my_devices()` and `end_device()` for the person's
own logins only, refresh tokens going with an ended login, nothing for a signed-out caller, and
0010 re-run last. Then step D2: the daily send cap (10 on Free, 50 on Pro, each team its own,
"Send again" counted, a withdrawn report's send not given back, a send older than 24 hours no
longer counting), a report with a note still saying `[timeframe]` refused, the send log and its
helpers closed to clients, and 0011 re-run after everything else, since re-running 0007 by
itself puts back `send_report()` without the cap. Then step D3b: with the service-role key, the
`report-file` function's lookup works, and nothing else on `report_deliveries` does (not the
recipient's address, the report, every column, or a change), and 0012 re-runs. Then step D4a:
the account a report was saved to reads it only through `received_reports()`, without the
sender's ids inside or out; the sender still reads its own row; nobody else gets either; the
saved account still reads the PDF, and the PDF check answers only for the asker's own; the
landlord sees whether a report files itself and stops it with `stop_auto_filing()`, not by
deleting the link; and 0013 re-runs after 0007's. Then step D4d: a check a landlord enters by
hand works out its next due date and moves it on when done again; the same one twice at a
property is refused, and nobody else can add one; its certificate goes in the landlord's own
folder (on Free with limits on, not at all), never names a file in another team's folder, and
nobody else can read or add one; the landlord can remove the check; and 0014 re-runs. Last, step
E1a: `apply_billing()`, called with the service-role key after every table privilege it held is
taken away (as on the live project). Nobody signed in or out can call it or read `stripe_events`,
and neither can the key itself read the table, which has RLS on with no policy. The first event
makes a team Pro with its seats, period end, Stripe ids and add-on (and the add-on's template
rows); the same event again changes nothing; an older one after a newer one is ignored, one from
the same second isn't; a declined card sets past due from the failed invoice (or the event's
time), a later past-due event doesn't restart the 7 days, paid clears it, and a late "declined"
after the payment changes nothing; `cancel_at` and the period end land and un-cancelling clears
them; add-ons are added and dropped (with a notice, and a new visit under a dropped one refused),
a pack that doesn't exist or `core` is skipped and reported, and the starter named as an add-on
stays the starter; another subscription's event changes nothing; an ended subscription moves the
team to Free, clears the subscription, removes the add-ons with a notice and keeps the starter,
members and visits, and the next subscription is taken up; a live subscription with no Pro seats,
or an `unpaid` one, is Free without add-ons; two events for one team at once queue on two
connections and the older one then sees the newer; a comped team's plan never changes, it can
hold a paid add-on and its comped pack stays comped, and when that subscription ends the add-on
goes even though Stripe still lists it; a landlord gets Pro and no packs; a team somehow without a
plan row gets one; an event
for no team or an unknown one is kept and a resend is a duplicate; a call missing its event id or
time is refused; and 0015 re-runs keeping the events already applied. Then step E3a:
`queue_billing_notices()`, which nobody signed in or out, nor the service-role key, can run (with Supabase's default grants put back before the re-run). A
Pro team whose end is 10 days away gets nothing; within 7 days one `week` notice with the end
date, which its owner sees, and nothing more on running again; in the last 24 hours the `day`
notice, once; cancelling again for another date gets its own; with hours left only the `day`
one, with 3 days left the `week` one at once; a comped team, a Free one, one past its 7 days of
a declined card and one whose end has passed get none, one inside its 7 days does; a landlord
account is told too; notices without a key are as before; members can neither change a key nor
add a notice; two runs at once on two connections add the notice once; and 0016 re-runs
keeping the notices. Then step E3b: without pg_cron 0016 still applies and its check says nothing
is scheduled; against a stand-in `cron` schema with pg_cron's `schedule()` and `job`, it
schedules the reminders at 7 minutes past every hour and a daily cleanup of the run history,
both as the function's owner, its check says scheduled, and re-running leaves one of each; the
hourly job's command adds the notice, and the cleanup keeps 30 days. Then step E4a: a payment just
declined gets the day 0 `payment_failed` notice with the failure time and the deadline, which the
owner sees, once; the failure time moving a little earlier sends no second one; day 3 and day 6
each once, and day 3 not before its time; nothing past the 7 days; paid and declined again a month later starts from day 0; a
team found on day 4 gets day 3 only; a team paying normally, a comped one, a Free one, one already
ended and a failure ahead of the clock get none; cancelled and declined gets both kinds in one
run; a landlord account is told too; and 0016 re-runs keeping them all. Then step E5a:
nobody signed in or out can take notices to email or say how one went; the notices already there
when 0017 is first applied are skipped, one added after is due, and a re-run skips nothing more;
a run takes the notice with its team and the owners' and admins' confirmed addresses only, and
for Pro ending the open visits and not the finished ones; it isn't taken twice; sent stays sent;
an unknown notice or a wrong outcome changes nothing; failed is tried again after 15 minutes a
try with its reason, up to 5 times, then given up; nobody to email is skipped; a run that died is
picked up after its 10 minutes; 25 at a time, oldest first; two runs at once on two connections
take different notices without waiting; members can't mark one emailed; without pg_cron, pg_net
and Vault nothing is scheduled, and with stand-ins a random secret is made once in Vault and
notify-admins is called every 5 minutes with it, the job never holding it; and 0017 re-runs
with Supabase's default grants put back and the key's own taken away, keeping what was emailed and granting the key again. Last, step E6's 0018:
after the re-runs above bring 0006's `create_team()` back, 0018 retires it again; existing teams
keep their packs; `create_team()` is closed to a signed-in person and, run directly, only refuses;
a new provider team gets its starter only (never AV), on Free, owned by its maker, with a long join
code, its settings, the maker's preferences, the three template rows and the pack's own, and can
start a visit; an AV team gets AV because it chose it; a landlord gets no pack; the sign-up
screen's six-argument call still works; a provider without a pack, an unknown account type, a
signed-out caller or no one signed in are refused; a team made any other way gets its Free plan
row and no pack; and 0018 re-runs changing nothing, closing sign-up to signed-out callers again with Supabase's default grant put back. Then 0019,
M.D.'s re-use test: a visit keeps the site it started at and follows a fix while unfinished;
nobody signed in can change it (sending the same back is fine); the database's copy wins over
the app's; a Free team with its inspection used renames a site and sends last month's visit, and
the report is for the old address, as it is after reopening, finishing and sending again, with
the old date; finished today with nothing sent, a fix still reaches the visit, but not once a
report has gone out, once it has been exported, or 7 days after; and re-running fills a visit
without a site, moves none that's kept, and leaves none without.

`00_supabase_stub.sql` stands in for the parts of Supabase plain Postgres lacks:
the `anon` / `authenticated` / `service_role` roles, `auth.users`, `auth.sessions` and
`auth.refresh_tokens` (with the live column types and cascade), `auth.uid()`,
a minimal `storage` schema, and Supabase's default privileges.

## Running it

Needs Postgres 16 you don't mind it creating roles on (never Supabase itself), and
`pip install "psycopg[binary]"`. From the repo root:

```
PGHOST=localhost PGUSER=postgres python3 docs/editions/test/run_tests.py supabase/migrations
```

It drops and recreates a database called `pemcora_editions_test`. Exit code is 0
only if every check passes.

This proves the SQL. It does not replace `tests/rls.mjs`, which proves the same
boundaries through the real Supabase API — extend that one as the features land.
