"""
Proves 0006 to 0023 on a throwaway local Postgres with a Supabase stub.

Applies 0001-0005 (the real files from the repo), creates a "legacy" team the way
the app did, then applies them twice (re-run safety) and drives every gate,
policy and RPC as real signed-in roles — RLS on, no superuser shortcuts.

    PGHOST=localhost PGUSER=postgres python3 docs/editions/test/run_tests.py supabase/migrations

All the files live in supabase/migrations. A second folder, if given, is where
they are read from instead (a copy with a fix being tried, say).

Connection details come from the usual libpq variables (PGHOST, PGPORT, PGUSER,
PGPASSWORD). It drops and recreates a database called pemcora_editions_test and
creates the roles anon / authenticated / service_role, so point it at a throwaway
server, never at Supabase. Needs: pip install "psycopg[binary]".
"""

import json
import sys
import threading
import uuid
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

import psycopg

OLD = Path(sys.argv[1])
NEW = Path(sys.argv[2]) if len(sys.argv) > 2 else OLD
EDITIONS = ("0006_editions.sql", "0007_compliance_and_reports.sql", "0008_signup.sql", "0009_due_opt_outs.sql",
            "0010_signed_in_devices.sql", "0011_report_sending.sql",
            "0012_report_file_access.sql", "0013_received_reports.sql",
            "0014_certificates.sql", "0015_billing.sql", "0016_billing_notices.sql",
            "0017_notice_emails.sql", "0018_retire_create_team.sql", "0019_visit_site.sql",
            "0020_observers.sql", "0021_free_teams_and_custom_list.sql",
            "0022_room_photos.sql", "0023_paused_subscription.sql")
STUB =Path(__file__).parent / "00_supabase_stub.sql"
TEST_DB = "pemcora_editions_test"
ADMIN = "dbname=postgres"
DSN = f"dbname={TEST_DB}"

failures = 0
passes = 0


def check(name, ok, extra=""):
    global failures, passes
    if ok:
        passes += 1
    else:
        failures += 1
    print(f"{'PASS' if ok else 'FAIL'}  {name}{(' — ' + extra) if extra else ''}")


# ── database ───────────────────────────────────────────────────────────────
with psycopg.connect(ADMIN, autocommit=True) as c:
    c.execute(f"drop database if exists {TEST_DB}")
    c.execute(f"create database {TEST_DB}")

db = psycopg.connect(DSN, autocommit=True)


def run_file(path):
    db.execute(Path(path).read_text())


def su(sql, params=None):
    """As the superuser (the SQL editor, or the service_role webhook)."""
    cur = db.execute(sql, params)
    return cur.fetchall() if cur.description else None


def su_raw(sql, params=None):
    """As the superuser with triggers off: for arranging history the gates would refuse."""
    with db.transaction():
        db.execute("set local session_replication_role = replica")
        db.execute(sql, params)


def act(uid, sql, params=None):
    """As a signed-in user (uid) or anonymous (None), with RLS in force."""
    with db.transaction():
        db.execute("select set_config('request.jwt.claim.sub', %s, true)", [str(uid) if uid else ""])
        db.execute("set local role " + ("authenticated" if uid else "anon"))
        cur = db.execute(sql, params)
        return cur.fetchall() if cur.description else None


def one(uid, sql, params=None):
    rows = act(uid, sql, params)
    return rows[0][0] if rows else None


def refused(name, uid, sql, params=None, contains=None, sqlstate=None):
    try:
        act(uid, sql, params)
    except psycopg.Error as e:
        msg = str(e).splitlines()[0]
        ok = (contains is None or contains.lower() in msg.lower()) and (sqlstate is None or e.sqlstate == sqlstate)
        check(name, ok, f"{e.sqlstate}: {msg}")
        return
    check(name, False, "the write was allowed")


def user(email, invite_token=None):
    """A confirmed account. With an invite token, as if it signed up from the link."""
    uid = uuid.uuid4()
    meta = json.dumps({"invite_token": str(invite_token)} if invite_token else {})
    su("insert into auth.users (id, email, raw_user_meta_data, email_confirmed_at) values (%s, %s, %s, now())",
       [uid, email, meta])
    return uid


# ── 0001-0005, and a team made the way the app makes one today ─────────────
# Not 0006 onwards, which sit in the same folder: the legacy team has to exist
# before they run, as the live team did.
run_file(STUB)
for f in sorted(OLD.glob("000*.sql")):
    if f.name not in EDITIONS:
        run_file(f)

O = user("owner@legacy.test")
O2 = user("colleague@legacy.test")
T0 = act(O, "select id, invite_code from public.create_team('Legacy AV', '')")[0]
T0, T0_CODE = T0[0], T0[1]
act(O2, "select public.join_team(%s)", [T0_CODE])
L0_CLIENT = uuid.uuid4()
L0 = uuid.uuid4()
act(O, "insert into public.clients (id, team_id, name) values (%s, %s, 'Acme Corp')", [L0_CLIENT, T0])
act(O, "insert into public.locations (id, client_id, team_id, address, suburb) values (%s, %s, %s, '1 George St', 'Sydney')",
    [L0, L0_CLIENT, T0])
act(O, "insert into public.visits (team_id, location_id, kind, completed_at) values (%s, %s, 'maintenance', now())", [T0, L0])

# ── 0006 to 0023, twice ────────────────────────────────────────────────────
for attempt in (1, 2):
    for f in EDITIONS:
        try:
            run_file(NEW / f)
            check(f"{f} applies (run {attempt})", True)
        except psycopg.Error as e:
            check(f"{f} applies (run {attempt})", False, str(e))
            sys.exit(1)

check("re-run did not duplicate plans", su("select count(*) from public.subscriptions")[0][0] == 1)
check("re-run did not duplicate packs", su("select count(*) from public.team_packs")[0][0] == 1)

v6 = su("""select (select count(*) from public.packs), (select count(*) from public.workflows),
                  (select count(*) from pg_constraint where conname in ('visits_kind_fkey','team_templates_kind_fkey'))""")[0]
check("catalogue: 5 packs, 9 workflows, both kind FKs", tuple(v6) == (5, 9, 2), str(v6))

# ── A. the team that existed before ────────────────────────────────────────
print("\n— Legacy team")
plan = su("select plan, comped, seats, monthly_visit_limit from public.subscriptions where team_id = %s", [T0])[0]
check("grandfathered: Pro, comped, unlimited seats and visits", tuple(plan) == ("pro", True, None, None), str(plan))
check("grandfathered: AV pack switched on",
      su("select pack_id, source from public.team_packs where team_id = %s", [T0]) == [("av", "comped")])
act(O, "insert into public.visits (team_id, location_id, kind) values (%s, %s, 'commissioning')", [T0, L0])
check("legacy team still starts AV visits", True)
for i in range(3):
    act(O, "select public.create_invite(%s, %s)", [T0, f"new{i}@legacy.test"])
check("legacy team can invite freely", True)
ent = one(O, "select public.team_entitlements(%s)", [T0])
check("entitlements read Pro with core + av", ent["is_pro"] and ent["packs"] == ["core", "av"], json.dumps(ent))

# ── B. a new AV team, as the sign-up screen makes one (create_organisation) ──
# (Until E6 this was today's create_team(), with AV from provision_team(); 0018
# retired both.)
print("\n— New AV team via create_organisation()")
N = user("newbie@test")
TN, TN_CODE = act(N, "select id, invite_code from public.create_organisation('Newbie AV', 'provider', 'av')")[0]
check("a new AV team lands on Free with AV as starter",
      su("select plan from public.subscriptions where team_id = %s", [TN])[0][0] == "free"
      and su("select pack_id, source from public.team_packs where team_id = %s", [TN]) == [("av", "starter")])

print("\n— With the switch off (as shipped)")
check("limits ship switched off", one(N, "select public.team_entitlements(%s)", [TN])["enforced"] is False)
N2 = user("newbie2@test")
act(N2, "select public.join_team(%s)", [TN_CODE])
check("…so tests/rls.mjs can still join a second person to a new Free team",
      su("select count(*) from public.team_members where team_id = %s", [TN])[0][0] == 2)
for i in range(6):
    lid = uuid.uuid4()
    act(N, "insert into public.clients (id, team_id, name) values (%s, %s, %s)", [lid, TN, f"C{i}"])
    act(N, "insert into public.locations (id, client_id, team_id) values (%s, %s, %s)", [lid, lid, TN])
    act(N, "insert into public.visits (team_id, location_id, kind) values (%s, %s, 'vic_smoke_alarm')", [TN, lid])
check("…and nothing is refused, but usage is still counted",
      su("select visits_started from public.team_usage where team_id = %s", [TN])[0][0] == 6)
refused("no client can flip the switch", N, "update public.app_settings set enforce_limits = true", sqlstate="42501")

su("update public.app_settings set enforce_limits = true")   # the day billing goes live
check("switched on from the SQL editor", one(N, "select public.team_entitlements(%s)", [TN])["enforced"] is True)

# ── C. a new electrician via create_organisation ───────────────────────────
print("\n— New electrician on Free with the VIC pack")
A = user("sparky@test")
TA = one(A, "select id from public.create_organisation('Sparky Co', 'provider', 'vic_rental')")
check("provider team with vic_rental as its only pack",
      su("select account_type from public.teams where id = %s", [TA])[0][0] == "provider"
      and su("select pack_id from public.team_packs where team_id = %s", [TA]) == [("vic_rental",)])
kinds = {r[0] for r in su("select kind from public.team_templates where team_id = %s", [TA])}
check("template rows exist for the pack's workflows",
      {"vic_electrical_safety", "vic_smoke_alarm"} <= kinds, str(sorted(kinds)))

CA = uuid.uuid4()
act(A, """insert into public.clients (id, team_id, name, contact_name, contact_email)
          values (%s, %s, 'Jane Landlord', 'Jane', 'jane@landlord.test')""", [CA, TA])
LOCS = []
for i in range(6):
    lid = uuid.uuid4()
    act(A, """insert into public.locations (id, client_id, team_id, address, suburb, state, site_type, is_rental)
              values (%s, %s, %s, %s, 'Richmond', 'VIC', 'residential', true)""",
        [lid, CA, TA, f"{i + 10} Smith St"])
    LOCS.append(lid)

refused("Free VIC team cannot start AV maintenance", A,
        "insert into public.visits (team_id, location_id, kind) values (%s, %s, 'maintenance')",
        [TA, LOCS[0]], contains="does not have the AV", sqlstate="PT402")

VISITS = [uuid.uuid4()]
act(A, "insert into public.visits (id, team_id, location_id, kind) values (%s, %s, %s, 'vic_electrical_safety')",
    [VISITS[0], TA, LOCS[0]])
check("one inspection starts on Free", True)
refused("the second this month is refused", A,
        "insert into public.visits (team_id, location_id, kind) values (%s, %s, 'vic_smoke_alarm')",
        [TA, LOCS[5]], contains="1 inspection a month", sqlstate="PT402")
check("a refused start does not use up allowance",
      su("select visits_started from public.team_usage where team_id = %s", [TA])[0][0] == 1)

last_year = datetime.now(timezone.utc) - timedelta(days=400)
OLDV = uuid.uuid4()
# Older work only comes in through the owner's one-time import window.
act(A, "select public.open_import_window(%s)", [TA])
act(A, """insert into public.visits (id, team_id, location_id, kind, started_at, completed_at)
          values (%s, %s, %s, 'vic_smoke_alarm', %s, %s)""", [OLDV, TA, LOCS[1], last_year, last_year])
check("an imported visit from last year is history, not usage",
      su("select visits_started from public.team_usage where team_id = %s", [TA])[0][0] == 1)

refused("Free team (1 seat) cannot invite", A, "select public.create_invite(%s, 'helper@test')", [TA],
        contains="seat", sqlstate="PT402")

act(A, "update public.teams set name = 'Sparky Electrical' where id = %s", [TA])
check("an admin can still rename the team",
      su("select name from public.teams where id = %s", [TA])[0][0] == "Sparky Electrical")
refused("nobody can change a team's account type from the app", A,
        "update public.teams set account_type = 'agency' where id = %s", [TA], sqlstate="42501")

refused("starter pack cannot be swapped once there is work under it", A,
        "select public.choose_starter_pack(%s, 'qld_electrical')", [TA], contains="cannot be swapped", sqlstate="PT402")
F = user("fresh@test")
TF = one(F, "select id from public.create_organisation('Fresh Co', 'provider', 'av')")
act(F, "select public.choose_starter_pack(%s, 'qld_electrical')", [TF])
check("an unused starter pack can be swapped",
      su("select pack_id from public.team_packs where team_id = %s", [TF]) == [("qld_electrical",)])

# ── D. compliance clock ────────────────────────────────────────────────────
print("\n— Re-check dates")
act(A, "update public.visits set completed_at = now(), outcome = 'compliant' where id = %s", [VISITS[0]])
item = su("""select obligation, interval_months, last_done_on, next_due_on, last_visit_id
               from public.compliance_items where location_id = %s""", [LOCS[0]])
today = su("select public.local_day(now())")[0][0]
check("completing a VIC electrical check starts a 24-month clock",
      len(item) == 1 and item[0][0] == "vic_electrical_safety" and item[0][1] == 24
      and item[0][2] == today and item[0][4] == VISITS[0]
      and item[0][3] == su("select (%s::date + interval '24 months')::date", [today])[0][0], str(item))
old_item = su("select last_done_on, next_due_on from public.compliance_items where location_id = %s and obligation = 'vic_smoke_alarm'",
              [LOCS[1]])
check("an imported completed visit builds its schedule too (12 months)", len(old_item) == 1, str(old_item))

refused("cannot hang an asset off another team's site", A,
        "insert into public.assets (team_id, location_id, asset_type) values (%s, %s, 'smoke_alarm')",
        [TA, L0], sqlstate="42501")
act(A, """insert into public.assets (team_id, location_id, asset_type, label, attributes, expires_on)
          values (%s, %s, 'smoke_alarm', 'Bedroom 1', '{"sensor":"photoelectric","power":"10yr_lithium"}', '2034-05-01')""",
    [TA, LOCS[0]])
X = user("outsider@test")
TX = one(X, "select id from public.create_organisation('Outsider', 'provider', 'av')")
check("another team cannot see that asset", one(X, "select count(*) from public.assets") == 0)

# ── E. photos are Pro ──────────────────────────────────────────────────────
print("\n— Photo evidence")
refused("Free team cannot attach a photo", A,
        "insert into public.attachments (team_id, visit_id, storage_path) values (%s, %s, %s)",
        [TA, VISITS[0], f"{TA}/{VISITS[0]}/p1.jpg"], contains="Pro", sqlstate="PT402")
refused("Free team cannot upload to evidence", A,
        "insert into storage.objects (bucket_id, name) values ('evidence', %s)", [f"{TA}/{VISITS[0]}/p1.jpg"],
        sqlstate="42501")

# the Stripe webhook, with the service_role key
su("update public.subscriptions set plan = 'pro', status = 'active', seats = 3 where team_id = %s", [TA])
for i in range(1, 5):   # Pro has no monthly cap; the delivery checks below use these
    VISITS.append(uuid.uuid4())
    act(A, "insert into public.visits (id, team_id, location_id, kind) values (%s, %s, %s, 'vic_electrical_safety')",
        [VISITS[i], TA, LOCS[i]])
act(A, "insert into storage.objects (bucket_id, name) values ('evidence', %s)", [f"{TA}/{VISITS[0]}/p1.jpg"])
act(A, "insert into public.attachments (team_id, visit_id, storage_path) values (%s, %s, %s)",
    [TA, VISITS[0], f"{TA}/{VISITS[0]}/p1.jpg"])
check("after upgrading, more inspections, a photo and its upload all go through", True)
refused("an attachment cannot claim another team's folder", A,
        "insert into public.attachments (team_id, visit_id, storage_path) values (%s, %s, %s)",
        [TA, VISITS[0], f"{TX}/x.jpg"], sqlstate="42501")
refused("a client cannot make itself Pro", A,
        "update public.subscriptions set seats = 99 where team_id = %s", [TA], sqlstate="42501")

# ── F. seats ───────────────────────────────────────────────────────────────
print("\n— Seats")
tok_b = one(A, "select token from public.create_invite(%s, 'b@test')", [TA])
B = user("b@test")
act(B, "select public.accept_invite(%s)", [tok_b])
check("Pro with 3 seats: second person joins",
      su("select count(*) from public.team_members where team_id = %s", [TA])[0][0] == 2)
act(A, "select public.create_invite(%s, 'c@test')", [TA])
refused("a fourth person cannot even be invited (2 members + 1 invited = 3)", A,
        "select public.create_invite(%s, 'd@test')", [TA], contains="already invited", sqlstate="PT402")
TA2 = one(A, "select id from public.create_organisation_for_pro('Sparky North', 'provider', 'vic_rental', '', null, '{}')")   # a second electrical team (D11)
refused("moving someone into a full team is refused", A,
        "select public.move_member(%s, %s, %s)", [B, TA, TA2], contains="seat", sqlstate="PT402")

# ── G. sending a report to the landlord ────────────────────────────────────
print("\n— Report delivery")
act(A, "insert into storage.objects (bucket_id, name) values ('reports', %s)", [f"{TA}/r1.pdf"])
refused("nobody uploads into another team's reports folder", X,
        "insert into storage.objects (bucket_id, name) values ('reports', %s)", [f"{TA}/fake.pdf"], sqlstate="42501")
refused("an unfinished visit's report cannot be sent", A,
        "select public.send_report(%s, 'jane@landlord.test')", [VISITS[2]], contains="Complete the visit")
refused("a report cannot point at another team's file", A,
        "select public.send_report(%s, 'jane@landlord.test', '{}', %s)", [VISITS[0], f"{TX}/x.pdf"],
        contains="own team")

d1 = act(A, """select id, token, site, snapshot from public.send_report(%s, ' Jane@Landlord.test ',
               '{"summary":"No faults","snapshot":true}', %s)""", [VISITS[0], f"{TA}/r1.pdf"])[0]
D1, TOK1, SITE1, SNAP1 = d1
check("send_report copies the site address from the database", SITE1["address"] == "10 Smith St", str(SITE1))
check("the provider's real name is stamped on the snapshot",
      SNAP1["provider"]["name"] == "Sparky Electrical" and SNAP1["summary"] == "No faults")
check("an outsider cannot see the delivery", one(X, "select count(*) from public.report_deliveries") == 0)
check("an outsider cannot read the file",
      one(X, "select count(*) from storage.objects where bucket_id = 'reports'") == 0)

prev = act(None, "select workflow, provider, outcome, snapshot, claimed from public.report_preview(%s)", [TOK1])
check("the emailed link previews without an account",
      prev and prev[0][0] == "Electrical safety check" and prev[0][1] == "Sparky Electrical"
      and prev[0][2] == "compliant" and prev[0][4] is False, str(prev))
check("the preview leaks no provider ids", "team_id" not in prev[0][3]["provider"])
check("opening the link is recorded", su("select opened_at is not null from public.report_deliveries where id = %s", [D1])[0][0])
refused("anonymous visitors cannot read deliveries at all", None,
        "select count(*) from public.report_deliveries", sqlstate="42501")

J = user("jane@landlord.test")
TJ = one(J, "select id from public.create_organisation('Jane''s rentals', 'landlord')")
check("landlord team has no inspection packs",
      su("select count(*) from public.team_packs where team_id = %s", [TJ])[0][0] == 0
      and one(J, "select public.team_entitlements(%s)", [TJ])["packs"] == ["core"])
JC = uuid.uuid4()
JL = uuid.uuid4()
act(J, "insert into public.clients (id, team_id, name) values (%s, %s, 'My properties')", [JC, TJ])
act(J, """insert into public.locations (id, client_id, team_id, address, suburb, state, site_type, is_rental)
          values (%s, %s, %s, '  10 SMITH st ', 'richmond', 'VIC', 'residential', true)""", [JL, JC, TJ])

refused("someone else holding the link cannot claim it", X,
        "select public.claim_report(%s, %s)", [TOK1, TX], contains="was sent to")
TJP = one(J, "select id from public.create_organisation('Jane Sparky', 'provider', 'av')")
refused("a report cannot be saved into a provider team, even the recipient's own", J,
        "select public.claim_report(%s, %s)", [TOK1, TJP], contains="landlord or agency")

claimed = act(J, "select recipient_team_id, recipient_location_id, filed_at from public.claim_report(%s, %s)", [TOK1, TJ])[0]
check("claiming files it under the matching property", claimed[0] == TJ and claimed[1] == JL and claimed[2] is not None,
      str(claimed))
ji = su("""select last_done_on, next_due_on, last_delivery_id, interval_months
             from public.compliance_items where team_id = %s and location_id = %s""", [TJ, JL])
check("the landlord's tracker now shows the check done and next due in 24 months",
      len(ji) == 1 and ji[0][0] == today and ji[0][2] == D1 and ji[0][3] == 24, str(ji))
check("the landlord can read the delivered file",
      one(J, "select count(*) from storage.objects where bucket_id = 'reports' and name = %s", [f"{TA}/r1.pdf"]) == 1)
check("the landlord sees none of the provider's own records",
      one(J, "select count(*) from public.visits where team_id = %s", [TA]) == 0
      and one(J, "select count(*) from public.clients where team_id = %s", [TA]) == 0
      and one(J, "select count(*) from public.locations where team_id = %s", [TA]) == 0)
# D4a (0013): the link holds the sender's site and team, so it's the sender's to
# read. The landlord sees it as "files itself" on the report instead.
check("the sender sees the site link; the landlord sees it only as the report filing itself; nobody else",
      one(A, "select count(*) from public.site_links") == 1 and one(J, "select count(*) from public.site_links") == 0
      and one(J, "select files_itself from public.received_reports() where id = %s", [D1]) is True
      and one(X, "select count(*) from public.site_links") == 0)

V2 = uuid.uuid4()
act(A, "insert into public.visits (id, team_id, location_id, kind) values (%s, %s, %s, 'vic_electrical_safety')",
    [V2, TA, LOCS[0]])
act(A, "update public.visits set completed_at = now(), outcome = 'non_compliant' where id = %s", [V2])
d2 = act(A, "select id, recipient_team_id, recipient_location_id from public.send_report(%s, 'jane@landlord.test')", [V2])[0]
check("the next report for that site files itself", d2[1] == TJ and d2[2] == JL, str(d2))
check("…and moves the landlord's tracker onto it",
      su("select last_delivery_id from public.compliance_items where team_id = %s and location_id = %s", [TJ, JL])[0][0] == d2[0])

act(A, "update public.visits set completed_at = now() where id = %s", [VISITS[1]])
tok3 = one(A, "select token from public.send_report(%s, 'jane@landlord.test')", [VISITS[1]])
unf = act(J, "select id, recipient_location_id from public.claim_report(%s, %s)", [tok3, TJ])[0]
check("a report for a property not yet in the account arrives unfiled", unf[1] is None)
JL2 = uuid.uuid4()
act(J, "insert into public.locations (id, client_id, team_id, address, suburb) values (%s, %s, %s, '11 Smith St', 'Richmond')",
    [JL2, JC, TJ])
filed = act(J, "select recipient_location_id from public.file_report(%s, %s)", [unf[0], JL2])[0][0]
check("…and the landlord files it", filed == JL2)
refused("a report cannot be filed into another team's property", J,
        "select public.file_report(%s, %s)", [unf[0], LOCS[2]], contains="not in this account")

wrong = one(A, "select id from public.send_report(%s, 'typo@landlrod.test')", [VISITS[0]])
act(A, "select public.revoke_report(%s)", [wrong])
check("a report sent to a typo can be withdrawn",
      su("select count(*) from public.report_deliveries where id = %s", [wrong])[0][0] == 0)
refused("a claimed report cannot be withdrawn", A, "select public.revoke_report(%s)", [D1], contains="already been saved")

refused("the internal filing function is not callable", A,
        "select public._file_delivery(%s, %s, %s, %s)", [D1, TA, LOCS[0], A], sqlstate="42501")
refused("deliveries cannot be edited directly", A,
        "update public.report_deliveries set recipient_email = 'x@test' where id = %s", [D1], sqlstate="42501")
act(A, "delete from storage.objects where bucket_id = 'reports' and name = %s", [f"{TA}/r1.pdf"])
check("a delivered report file cannot be deleted by the sender",
      su("select count(*) from storage.objects where bucket_id = 'reports' and name = %s", [f"{TA}/r1.pdf"])[0][0] == 1)
check("entitlements are private to members", one(X, "select public.team_entitlements(%s)", [TA]) is None)


def add_site(uid, team, name, contact_name="", contact_email=""):
    """A client with one site, as the app makes them. Returns (client id, location id)."""
    cid, lid = uuid.uuid4(), uuid.uuid4()
    act(uid, "insert into public.clients (id, team_id, name, contact_name, contact_email) values (%s, %s, %s, %s, %s)",
        [cid, team, name, contact_name, contact_email])
    act(uid, "insert into public.locations (id, client_id, team_id, address, suburb) values (%s, %s, %s, %s, 'Richmond')",
        [lid, cid, team, f"{name} St"])
    return cid, lid


def add_location(uid, team, cid, address):
    lid = uuid.uuid4()
    act(uid, "insert into public.locations (id, client_id, team_id, address, suburb) values (%s, %s, %s, %s, 'Richmond')",
        [lid, cid, team, address])
    return lid


def start_visit(uid, team, lid, kind, completed=False, started_at=None):
    vid = uuid.uuid4()
    act(uid, "insert into public.visits (id, team_id, location_id, kind, started_at) values (%s, %s, %s, %s, coalesce(%s, now()))",
        [vid, team, lid, kind, started_at])
    if completed:
        act(uid, "update public.visits set completed_at = now() where id = %s", [vid])
    return vid


def months_after(d, n):
    return su("select (%s::date + make_interval(months => %s))::date", [d, n])[0][0]


def usage(team):
    rows = su("select period, visits_started from public.team_usage where team_id = %s", [team])
    return rows[0] if rows else (None, 0)


now = datetime.now(timezone.utc)
this_month = today.replace(day=1)

# ── H. a second device joins; a different visit is refused ─────────────────
print("\n— A second device on the same visit")
S2 = user("two-devices@test")
TS2 = one(S2, "select id from public.create_organisation('Two Devices', 'provider', 'vic_rental')")
_, S2_L1 = add_site(S2, TS2, "Elm")
_, S2_L2 = add_site(S2, TS2, "Oak")
start_visit(S2, TS2, S2_L1, "vic_smoke_alarm")
refused("with the allowance used, a second device starting the same open visit gets 23505 — the app joins it", S2,
        "insert into public.visits (team_id, location_id, kind) values (%s, %s, 'vic_smoke_alarm')",
        [TS2, S2_L1], contains="visits_one_open_per_kind_idx", sqlstate="23505")
refused("…while a different visit is still refused with 402", S2,
        "insert into public.visits (team_id, location_id, kind) values (%s, %s, 'vic_smoke_alarm')",
        [TS2, S2_L2], contains="1 inspection a month", sqlstate="PT402")
check("…and only the one inspection is counted", usage(TS2) == (this_month, 1), str(usage(TS2)))

# ── I. honest dates ────────────────────────────────────────────────────────
print("\n— Visit dates")
DT = user("dates@test")
TD = one(DT, "select id from public.create_organisation('Dated', 'provider', 'vic_rental')")
su("update public.subscriptions set plan = 'pro' where team_id = %s", [TD])   # the webhook; no allowance in the way
_, TD_L1 = add_site(DT, TD, "Ash")
_, TD_L2 = add_site(DT, TD, "Birch")
start_visit(DT, TD, TD_L1, "vic_smoke_alarm", started_at=now - timedelta(days=6))
check("a visit started 6 days ago (an offline device) is accepted and counted in this month by the server's clock",
      usage(TD) == (this_month, 1), str(usage(TD)))
refused("a start date 8 days ago is refused", DT,
        "insert into public.visits (team_id, location_id, kind, started_at) values (%s, %s, 'vic_smoke_alarm', %s)",
        [TD, TD_L2, now - timedelta(days=8)], contains="more than 7 days ago", sqlstate="23514")
refused("a start date 2 hours ahead is refused", DT,
        "insert into public.visits (team_id, location_id, kind, started_at) values (%s, %s, 'vic_smoke_alarm', %s)",
        [TD, TD_L2, now + timedelta(hours=2)], contains="in the future", sqlstate="23514")
refused("a visit inserted already completed 9 days ago is refused", DT,
        "insert into public.visits (team_id, location_id, kind, completed_at) values (%s, %s, 'vic_smoke_alarm', %s)",
        [TD, TD_L2, now - timedelta(days=9)], contains="completion date", sqlstate="23514")
check("a refused start counts nothing", usage(TD)[1] == 1)

LONG = start_visit(DT, TD, TD_L2, "vic_smoke_alarm")
su_raw("update public.visits set started_at = now() - interval '20 days' where id = %s", [LONG])
refused("completing with a date 8 days ago is refused", DT,
        "update public.visits set completed_at = now() - interval '8 days' where id = %s", [LONG], sqlstate="23514")
act(DT, "update public.visits set completed_at = now() where id = %s", [LONG])
check("a visit started 20 days ago can still be finished today",
      su("select completed_at is not null from public.visits where id = %s", [LONG])[0][0])
refused("a completion date cannot later be moved into the past through the API", DT,
        "update public.visits set completed_at = now() - interval '9 days' where id = %s", [LONG], sqlstate="23514")
refused("nor can a start date", DT,
        "update public.visits set started_at = now() - interval '25 days' where id = %s", [LONG], sqlstate="23514")
act(DT, "update public.visits set technician = 'Sam', started_at = started_at, completed_at = completed_at where id = %s", [LONG])
check("sending a 20-day-old start date back unchanged with another edit passes",
      su("select technician from public.visits where id = %s", [LONG])[0][0] == "Sam")
act(DT, "update public.visits set completed_at = null where id = %s", [LONG])
act(DT, "update public.visits set completed_at = now() where id = %s", [LONG])
check("reopening and completing again passes", True)

# ── J. the one-time import window ──────────────────────────────────────────
print("\n— Import window")
DA = user("dates-admin@test")
su("insert into public.team_members (team_id, user_id, role) values (%s, %s, 'admin')", [TD, DA])
refused("an admin cannot open it — the owner only", DA, "select public.open_import_window(%s)", [TD],
        contains="owner", sqlstate="42501")
w1 = one(DT, "select public.open_import_window(%s)", [TD])
w2 = one(DT, "select public.open_import_window(%s)", [TD])
check("the owner opens it for 15 minutes; asking again inside it returns the same closing time",
      w1 is not None and w1 == w2
      and su("select import_open_until - import_used_at from public.teams where id = %s", [TD])[0][0] == timedelta(minutes=15))
check("entitlements say the import has been used", one(DT, "select public.team_entitlements(%s)", [TD])["import_used"] is True)
before = usage(TD)[1]
_, TD_L3 = add_site(DT, TD, "Cedar")
start_visit(DT, TD, TD_L3, "vic_electrical_safety", started_at=now - timedelta(days=400))
check("inside it, a visit from last year goes in and is history, not usage", usage(TD)[1] == before)
_, TD_L4 = add_site(DT, TD, "Douglas")
start_visit(DT, TD, TD_L4, "vic_electrical_safety")
check("inside it, a visit from this month still counts", usage(TD)[1] == before + 1)
su("update public.teams set import_open_until = now() - interval '1 second' where id = %s", [TD])
refused("once it has closed it never opens again", DT, "select public.open_import_window(%s)", [TD],
        contains="already used", sqlstate="PT409")
refused("…and the app cannot reset it", DT, "update public.teams set import_used_at = null where id = %s", [TD],
        sqlstate="42501")
_, TD_L5 = add_site(DT, TD, "Elder")
refused("…so the date check is back", DT,
        "insert into public.visits (team_id, location_id, kind, started_at) values (%s, %s, 'vic_smoke_alarm', %s)",
        [TD, TD_L5, now - timedelta(days=30)], sqlstate="23514")

# ── K. card declined, and cancelling ───────────────────────────────────────
print("\n— Billing dates")
GR = user("grace@test")
TG = one(GR, "select id from public.create_organisation('Graceful', 'provider', 'av')")
su("update public.subscriptions set plan = 'pro', status = 'past_due' where team_id = %s", [TG])
since = su("select past_due_since from public.subscriptions where team_id = %s", [TG])[0][0]
check("going past due starts the 7-day clock", since is not None)
su("update public.subscriptions set status = 'past_due' where team_id = %s", [TG])
check("Stripe repeating past_due keeps the first date",
      su("select past_due_since from public.subscriptions where team_id = %s", [TG])[0][0] == since)
su("update public.subscriptions set past_due_since = now() - interval '6 days' where team_id = %s", [TG])
check("past due on day 6 is still Pro", su("select public.team_is_pro(%s)", [TG])[0][0] is True)
check("…and entitlements give the day Pro ends",
      one(GR, "select public.team_entitlements(%s)", [TG])["past_due_until"] is not None)
su("update public.subscriptions set past_due_since = now() - interval '8 days' where team_id = %s", [TG])
check("past due on day 8 is Free, whether or not Stripe has said so", su("select public.team_is_pro(%s)", [TG])[0][0] is False)
su("update public.subscriptions set status = 'active' where team_id = %s", [TG])
check("a successful payment clears the clock and restores Pro",
      su("select past_due_since is null, public.team_is_pro(%s) from public.subscriptions where team_id = %s",
         [TG, TG])[0] == (True, True))
su("update public.subscriptions set cancel_at = now() + interval '3 days' where team_id = %s", [TG])
check("cancelled, but inside the paid period: still Pro", su("select public.team_is_pro(%s)", [TG])[0][0] is True)
su("update public.subscriptions set cancel_at = now() - interval '1 minute' where team_id = %s", [TG])
check("after cancel_at: Free, even before the webhook changes the status",
      su("select public.team_is_pro(%s)", [TG])[0][0] is False)

# ── L. the catalogue, and no silent AV ─────────────────────────────────────
print("\n— Catalogue")
check("packs: core, av, vic_rental, qld_electrical, electrical_general — qld_smoke is gone",
      {r[0] for r in su("select id from public.packs")}
      == {"core", "av", "vic_rental", "qld_electrical", "electrical_general"})
wf = {r[0]: r[1:] for r in su("select id, pack_id, default_interval_months, interval_fixed from public.workflows")}
check("qld_electrical: the smoke alarm check (12, fixed) and the new electrical check (24, adjustable)",
      wf["qld_smoke_alarm"] == ("qld_electrical", 12, True) and wf["qld_electrical_safety"] == ("qld_electrical", 24, False))
check("electrical_general: electrical_safety (24) and smoke_alarm_check (12), both adjustable",
      wf["electrical_safety"] == ("electrical_general", 24, False)
      and wf["smoke_alarm_check"] == ("electrical_general", 12, False))
check("only the three intervals the law sets are fixed",
      {k for k, v in wf.items() if v[2]} == {"vic_electrical_safety", "vic_smoke_alarm", "qld_smoke_alarm"})
NP = user("no-pack@test")
refused("a new provider team must say which pack it starts with — no silent AV", NP,
        "select public.create_organisation('No Pack', 'provider')", contains="Choose the pack")
refused("…a blank pack is no pack", NP,
        "select public.create_organisation('No Pack', 'provider', '  ')", contains="Choose the pack")
check("…and nothing was created", su("select count(*) from public.teams where name = 'No Pack'")[0][0] == 0)
TEP = one(NP, "select id from public.create_organisation('Baseline Sparks', 'provider', 'electrical_general')")
check("an electrician outside VIC and QLD starts on electrical_general",
      su("select pack_id from public.team_packs where team_id = %s", [TEP]) == [("electrical_general",)])

# ── M. seat races ──────────────────────────────────────────────────────────
print("\n— Seat races")
SO = user("seats-owner@test")
TSR, TSR_CODE = act(SO, "select id, invite_code from public.create_organisation('Last Seat', 'provider', 'av')")[0]
su("update public.subscriptions set plan = 'pro', seats = 2 where team_id = %s", [TSR])
inv_bee = act(SO, "select id, token, invitee_name from public.create_invite(%s, 'bee@seats.test', 'Bee Smith')", [TSR])[0]
check("an invitation carries the invitee's name", inv_bee[2] == "Bee Smith")
CODER = user("coder@seats.test")
joined = one(CODER, "select public.join_team(%s)", [TSR_CODE])
check("someone joining with the team code takes the last seat",
      joined.get("status") == "joined" and joined.get("id") == str(TSR), json.dumps(joined))
BEE = user("bee@seats.test")
res = one(BEE, "select public.accept_invite(%s)", [inv_bee[1]])
# E6e (M.D., 11 November, 2.7): on Pro the one who arrives second comes in as an observer.
check("on Pro, the invitee who arrives second joins as an observer (E6e), not refused",
      res.get("status") == "joined" and res.get("seat") is False, json.dumps(res))
check("…in the team without a seat",
      su("select has_seat from public.team_members where team_id = %s and user_id = %s", [TSR, BEE]) == [(False,)])
notes = act(SO, "select kind, payload from public.team_notices where team_id = %s", [TSR])
check("…and the owner gets a notice naming them, joined as an observer",
      len(notes) == 1 and notes[0][0] == "joined_as_observer"
      and notes[0][1]["name"] == "Bee Smith" and notes[0][1]["email"] == "bee@seats.test", str(notes))

# On Free it's refused, as before: the invitation went out while the team had
# room, then the team dropped to Free (its one seat, the owner's, taken).
su("update public.subscriptions set seats = 3 where team_id = %s", [TSR])
inv_dee = act(SO, "select id, token from public.create_invite(%s, 'dee@seats.test', 'Dee Smith')", [TSR])[0]
su("update public.subscriptions set plan = 'free' where team_id = %s", [TSR])
DEE = user("dee@seats.test")
res = one(DEE, "select public.accept_invite(%s)", [inv_dee[1]])
check("on Free, the invitee who arrives to a full team gets {status: full}, not an error",
      res.get("status") == "full" and "id" not in res, json.dumps(res))
inv = su("select cancelled_at is not null, cancel_reason, accepted_at from public.team_invites where id = %s", [inv_dee[0]])[0]
check("…their invitation is cancelled, reason no_seats", inv[0] and inv[1] == "no_seats" and inv[2] is None, str(inv))
check("…and they are not in the team",
      su("select count(*) from public.team_members where team_id = %s and user_id = %s", [TSR, DEE])[0][0] == 0)
notes = act(SO, "select kind, payload from public.team_notices where team_id = %s and kind = 'invite_cancelled_no_seats'", [TSR])
check("the owner gets a notice naming them",
      len(notes) == 1 and notes[0][1]["name"] == "Dee Smith" and notes[0][1]["email"] == "dee@seats.test", str(notes))
inv_bee = inv_dee
check("a plain member does not see notices", one(CODER, "select count(*) from public.team_notices") == 0)
act(SO, "update public.team_notices set read_at = now() where team_id = %s", [TSR])
check("an owner marks a notice read",
      su("select read_at is not null from public.team_notices where team_id = %s", [TSR])[0][0])
refused("…but cannot change anything else on it", SO,
        "update public.team_notices set kind = 'x' where team_id = %s", [TSR], sqlstate="42501")
refused("nobody writes notices directly", SO,
        "insert into public.team_notices (team_id, kind) values (%s, 'fake')", [TSR], sqlstate="42501")
check("the invitation link now says it was cancelled",
      act(None, "select cancelled from public.invite_preview(%s)", [inv_bee[1]]) == [(True,)])
refused("trying it again says the team is full", DEE, "select public.accept_invite(%s)", [inv_bee[1]],
        contains="This team is full. Ask the person who invited you.")
LATE = user("late@seats.test")
check("joining a full Free team by code returns {status: full}, with nobody to notify",
      one(LATE, "select public.join_team(%s)", [TSR_CODE]).get("status") == "full"
      and su("select count(*) from public.team_notices where team_id = %s and kind = 'invite_cancelled_no_seats'", [TSR])[0][0] == 1)
refused("clients cannot insert invitations directly", SO,
        "insert into public.team_invites (team_id, email) values (%s, 'direct@seats.test')", [TSR], sqlstate="42501")
refused("…or un-cancel one", SO,
        "update public.team_invites set cancelled_at = null where team_id = %s", [TSR], sqlstate="42501")
refused("the shared seat check is not callable by clients", SO,
        "select public.claim_seat(%s, %s)", [TSR, inv_bee[0]], sqlstate="42501")

su("update public.subscriptions set plan = 'pro', seats = 3 where team_id = %s", [TSR])
tok_eve = one(SO, "select token from public.create_invite(%s, 'eve@seats.test', 'Eve Jones')", [TSR])
su("update public.subscriptions set plan = 'free' where team_id = %s", [TSR])   # dropped to Free after it went out
EVE = user("eve@seats.test", invite_token=tok_eve)
check("confirming an email into a Free team that has filled up adds nobody, and the sign-up still succeeds",
      su("select count(*) from auth.users where id = %s", [EVE])[0][0] == 1
      and su("select count(*) from public.team_members where team_id = %s and user_id = %s", [TSR, EVE])[0][0] == 0)
check("…the invitation is cancelled and the notice names Eve",
      su("select cancel_reason from public.team_invites where token = %s", [tok_eve])[0][0] == "no_seats"
      and su("select count(*) from public.team_notices where team_id = %s and payload->>'name' = 'Eve Jones'",
             [TSR])[0][0] == 1)
su("update public.subscriptions set plan = 'pro', seats = 5 where team_id = %s", [TSR])
tok_fay =one(SO, "select token from public.create_invite(%s, 'fay@seats.test')", [TSR])
FAY = user("fay@seats.test")
res = one(FAY, "select public.accept_invite(%s)", [tok_fay])
check("with a seat free, accept_invite still returns the team's id and name (all today's app reads)",
      res.get("status") == "joined" and res.get("id") == str(TSR) and res.get("name") == "Last Seat", json.dumps(res))
tok_gus = one(SO, "select token from public.create_invite(%s, 'gus@seats.test')", [TSR])
GUS = user("gus@seats.test", invite_token=tok_gus)
check("…and confirming an email from an invitation still adds the person",
      su("select count(*) from public.team_members where team_id = %s and user_id = %s", [TSR, GUS])[0][0] == 1)

# ── N. regular PM visits ───────────────────────────────────────────────────
print("\n— Regular intervals")
PO = user("pm-owner@test")
TPM = one(PO, "select id from public.create_organisation('Regular AV', 'provider', 'av')")
su("update public.subscriptions set plan = 'pro' where team_id = %s", [TPM])
PM_MEMBER = user("pm-member@test")
act(PM_MEMBER, "select public.join_team(%s)", [su("select invite_code from public.teams where id = %s", [TPM])[0][0]])
ACME, P1 = add_site(PO, TPM, "Acme", "Ann", "ann@acme.test")   # gets a PM visit
P2 = add_location(PO, TPM, ACME, "2 Acme St")                   # never visited
BOLT, P3 = add_site(PO, TPM, "Bolt")                            # another client
start_visit(PO, TPM, P1, "maintenance", completed=True)
check("with no interval set, a PM visit starts no schedule (AV PM has no default)",
      su("select count(*) from public.compliance_items where team_id = %s", [TPM])[0][0] == 0)
refused("a plain member cannot set the interval", PM_MEMBER,
        "select public.set_workflow_interval(%s, 'maintenance', null, 3)", [TPM], contains="owner or admin")
refused("an interval fixed by law cannot be changed", PO,
        "select public.set_workflow_interval(%s, 'vic_smoke_alarm', null, 6)", [TPM], contains="set by law")
refused("another team's client is refused", PO,
        "select public.set_workflow_interval(%s, 'maintenance', %s, 6)", [TPM, CA], contains="not in this team")
refused("nobody writes intervals directly", PO,
        "insert into public.workflow_intervals (team_id, workflow_id, interval_months) values (%s, 'maintenance', 1)",
        [TPM], sqlstate="42501")


def pm_items():
    return {r[0]: r[1:] for r in su("""select location_id, next_due_on, interval_months, active
                                         from public.compliance_items
                                        where team_id = %s and obligation = 'maintenance'""", [TPM])}


act(PO, "select public.set_workflow_interval(%s, 'maintenance', null, 3)", [TPM])
items = pm_items()
check("a team default of 3 months gives every site an item", set(items) == {P1, P2, P3}, str(items))
check("…the visited site is due 3 months after its PM visit", items[P1] == (months_after(today, 3), 3, True), str(items[P1]))
check("…and the others have no due date yet", items[P2][0] is None and items[P3][0] is None)
act(PO, "select public.set_workflow_interval(%s, 'maintenance', %s, 6)", [TPM, ACME])
items = pm_items()
check("a client's own interval recalculates that client's sites", items[P1] == (months_after(today, 6), 6, True), str(items[P1]))
check("…and leaves other clients on the team default", items[P3][1] == 3)
act(PO, "select public.set_workflow_interval(%s, 'maintenance', null, 4)", [TPM])
check("changing the team default leaves the client's own interval alone",
      pm_items()[P1][1] == 6 and pm_items()[P3][1] == 4)
act(PO, "select public.set_workflow_interval(%s, 'maintenance', %s, null)", [TPM, ACME])
check("'use team default' puts the client back on it, due dates and all",
      pm_items()[P1][:2] == (months_after(today, 4), 4))
check("members read the intervals; other teams do not",
      one(PM_MEMBER, "select count(*) from public.workflow_intervals") == 1
      and one(X, "select count(*) from public.workflow_intervals") == 0)
P4 = add_location(PO, TPM, BOLT, "4 Bolt St")
start_visit(PO, TPM, P4, "maintenance", completed=True)
check("a site added later joins the schedule on its first PM visit", pm_items()[P4][:2] == (months_after(today, 4), 4))

# ── O. the Due page ────────────────────────────────────────────────────────
print("\n— Due list")
act(PO, "insert into public.assets (team_id, location_id, asset_type, label, expires_on) values (%s, %s, 'smoke_alarm', 'Hall', %s)",
    [TPM, P2, today + timedelta(days=40)])
act(PO, "insert into public.assets (team_id, location_id, asset_type, label, expires_on) values (%s, %s, 'smoke_alarm', 'Far off', %s)",
    [TPM, P2, today + timedelta(days=400)])
act(PO, """insert into public.assets (team_id, location_id, asset_type, label, expires_on, removed_at)
           values (%s, %s, 'smoke_alarm', 'Replaced', %s, now())""", [TPM, P2, today + timedelta(days=10)])
su("update public.compliance_items set next_due_on = %s where location_id = %s", [today - timedelta(days=5), P4])
due = act(PO, "select kind, due_on, location_id, label, client_name, contact_name, address from public.due_list(%s)", [TPM])
kinds = {(r[0], r[2]) for r in due}
check("an overdue check is listed, first", due and due[0][0] == "overdue" and due[0][2] == P4, str(due))
check("sites on the regular interval with no PM visit yet are 'not done yet'",
      ("not_done_yet", P2) in kinds and ("not_done_yet", P3) in kinds)
check("a check due beyond 60 days is not listed", not any(r[2] == P1 for r in due))
check("an alarm expiring within 3 months is listed; a far-off one and a replaced one are not",
      [r[3] for r in due if r[0] == "expiring"] == ["Hall"])
check("each row carries its client, contact and address",
      any(r[4] == "Acme" and r[5] == "Ann" and r[6] == "2 Acme St" for r in due))
check("a wider window brings the later check in",
      any(r[2] == P1 for r in act(PO, "select kind, due_on, location_id from public.due_list(%s, 200)", [TPM])))
check("members see the same list; other teams see nothing",
      len(act(PM_MEMBER, "select * from public.due_list(%s)", [TPM])) == len(due)
      and act(X, "select * from public.due_list(%s)", [TPM]) == [])
refused("anonymous callers cannot read it", None, "select * from public.due_list(%s)", [TPM], sqlstate="42501")
su("update public.compliance_items set active = false where location_id = %s and obligation = 'maintenance'", [P3])
check("a check switched off for a site stays off the list",
      not any(r[2] == P3 for r in act(PO, "select kind, due_on, location_id from public.due_list(%s)", [TPM])))
act(PO, "select public.set_workflow_interval(%s, 'maintenance', null, null)", [TPM])
check("removing the team default switches every PM item off, and 'not done yet' goes with it",
      su("select count(*) from public.compliance_items where team_id = %s and obligation = 'maintenance' and active",
         [TPM])[0][0] == 0
      and not any(r[0] == "not_done_yet" for r in act(PO, "select kind, due_on from public.due_list(%s)", [TPM])))

_, EG_L = add_site(NP, TEP, "Gum")
su("update public.subscriptions set plan = 'pro' where team_id = %s", [TEP])
start_visit(NP, TEP, EG_L, "electrical_safety", completed=True)
eg = lambda: su("select interval_months, next_due_on, active from public.compliance_items where location_id = %s", [EG_L])[0]
check("electrical_safety starts on its own 24-month default", eg()[0] == 24)
act(NP, "select public.set_workflow_interval(%s, 'electrical_safety', null, 36)", [TEP])
check("a team default of 36 months applies to it", eg()[:2] == (36, months_after(today, 36)))
act(NP, "select public.set_workflow_interval(%s, 'electrical_safety', null, null)", [TEP])
check("removing it falls back to 24 months and keeps the check on", eg() == (24, months_after(today, 24), True))

# ── P. reminder switches and the opt-out link ──────────────────────────────
print("\n— Reminders")
act(PO, "update public.team_settings set reminders_enabled = false where team_id = %s", [TPM])
check("an owner switches the whole team's reminders off",
      su("select reminders_enabled from public.team_settings where team_id = %s", [TPM])[0][0] is False)
act(PO, "update public.team_settings set reminders_enabled = true where team_id = %s", [TPM])
act(PM_MEMBER, "update public.team_settings set reminders_enabled = false where team_id = %s", [TPM])
check("a plain member cannot", su("select reminders_enabled from public.team_settings where team_id = %s", [TPM])[0][0] is True)
act(PM_MEMBER, "update public.clients set reminders_enabled = false where id = %s", [BOLT])
act(PM_MEMBER, "update public.compliance_items set reminders_enabled = false where location_id = %s", [P4])
check("a member switches one client, and one check, off",
      su("select reminders_enabled from public.clients where id = %s", [BOLT])[0][0] is False
      and su("select reminders_enabled from public.compliance_items where location_id = %s", [P4])[0][0] is False)

opt_item, opt_tok = su("""select id, reminder_token from public.compliance_items
                           where location_id = %s and obligation = 'vic_electrical_safety'""", [LOCS[0]])[0]
r = act(None, "select provider, address, suburb from public.reminder_opt_out(%s)", [opt_tok])
check("'No longer needed' works without signing in and returns only the business name and address",
      r == [("Sparky Electrical", "10 Smith St", "Richmond")], str(r))
row = su("select reminders_enabled, opted_out_at is not null, opted_out_via from public.compliance_items where id = %s",
         [opt_item])[0]
check("…switches that check's reminders off and records how", tuple(row) == (False, True, "email_link"), str(row))
n = act(A, "select payload from public.team_notices where team_id = %s and kind = 'reminder_opt_out'", [TA])
check("…and tells the electrician who and where",
      len(n) == 1 and n[0][0]["contact_name"] == "Jane" and n[0][0]["address"] == "10 Smith St", str(n))
act(None, "select * from public.reminder_opt_out(%s)", [opt_tok])
check("clicking it twice tells them once",
      su("select count(*) from public.team_notices where team_id = %s and kind = 'reminder_opt_out'", [TA])[0][0] == 1)
check("an unknown token returns nothing", act(None, "select * from public.reminder_opt_out(%s)", [uuid.uuid4()]) == [])
su("update public.team_settings set company = %s where team_id = %s",
   [json.dumps({"name": "Sparky Electrical Pty Ltd"}), TA])
check("the business name from the company details comes first",
      act(None, "select provider from public.reminder_opt_out(%s)", [opt_tok]) == [("Sparky Electrical Pty Ltd",)])

# ── Q. checks entered by hand ──────────────────────────────────────────────
print("\n— Hand-entered checks")
_, GAS_L = add_site(J, TJ, "Gas")
gas = one(J, """insert into public.compliance_items (team_id, location_id, obligation, label, interval_months, last_done_on)
               values (%s, %s, 'gas_safety', 'Gas safety check', 24, '2026-03-01') returning id""", [TJ, GAS_L])
gas_row = lambda: su("select next_due_on, last_reminded_at from public.compliance_items where id = %s", [gas])[0]
check("a gas check recorded as done on 1 March 2026 is next due 1 March 2028", gas_row()[0] == date(2028, 3, 1))
su("update public.compliance_items set last_reminded_at = now() where id = %s", [gas])
act(J, "update public.compliance_items set last_done_on = '2026-09-01' where id = %s", [gas])
check("a newer date done moves the due date on and restarts the reminders", gas_row() == (date(2028, 9, 1), None))
act(J, "update public.compliance_items set interval_months = 12 where id = %s", [gas])
check("a new interval moves the due date too", gas_row()[0] == date(2027, 9, 1))
act(J, "update public.compliance_items set last_done_on = '2026-10-01', next_due_on = '2027-06-30' where id = %s", [gas])
check("a due date typed in the same change is kept as typed", gas_row()[0] == date(2027, 6, 30))

# ── R. report links, and the sign-off on the report ────────────────────────
print("\n— Report links and sign-off")
RO = user("signer@test")
TRO = one(RO, "select id from public.create_organisation('Signed Sparks', 'provider', 'vic_rental')")
su("update public.subscriptions set plan = 'pro' where team_id = %s", [TRO])
act(RO, "update public.member_prefs set licence_number = 'REC-123' where team_id = %s and user_id = %s", [TRO, RO])
check("a technician records their own licence number",
      su("select licence_number from public.member_prefs where team_id = %s and user_id = %s", [TRO, RO])[0][0] == "REC-123")
_, RL = add_site(RO, TRO, "Willow", "Kim", "kim@landlord.test")
RV = start_visit(RO, TRO, RL, "vic_electrical_safety")
refused("a signature over 50 KB is refused", RO, "update public.visits set signoff = %s where id = %s",
        [json.dumps({"signature": "M" + "0" * 52000}), RV], sqlstate="23514")
refused("a sign-off has to be an object", RO, "update public.visits set signoff = '\"Sam\"' where id = %s", [RV],
        sqlstate="23514")
SIGNOFF = {"technician": "Sam Sparks", "licence_number": "REC-123",
           "signed_at": datetime.now(timezone.utc).isoformat(), "signature": "M0 0 L10 10"}
APP_KEYS = ("technician", "licence_number", "signature")
act(RO, "update public.visits set signoff = %s, completed_at = now(), outcome = 'compliant' where id = %s",
    [json.dumps(SIGNOFF), RV])
RD, RTOK, RSNAP = act(RO, "select id, token, snapshot from public.send_report(%s, 'kim@landlord.test', %s)",
                      [RV, json.dumps({"signoff": {"technician": "Forged"}, "summary": "All good"})])[0]
check("the visit's sign-off reaches the delivered report, over anything the app sent",
      all(RSNAP["signoff"][k] == SIGNOFF[k] for k in APP_KEYS) and RSNAP["summary"] == "All good",
      str(RSNAP.get("signoff")))
check("…carrying who signed it, recorded by the database",
      RSNAP["signoff"].get("signed_by") == str(RO) and RSNAP["signoff"].get("recorded_at"), str(RSNAP.get("signoff")))
check("the link's public view lasts 90 days",
      su("select link_expires_at::date - sent_at::date from public.report_deliveries where id = %s", [RD])[0][0] == 90)
pv = act(None, "select status, workflow, provider, snapshot from public.report_preview(%s)", [RTOK])
check("a fresh link shows the report (status ok)",
      pv and pv[0][0] == "ok" and pv[0][1] == "Electrical safety check"
      and all(pv[0][3]["signoff"][k] == SIGNOFF[k] for k in APP_KEYS), str(pv))
check("…without the signer's account id, like the provider's team id",
      "signed_by" not in pv[0][3]["signoff"] and "team_id" not in pv[0][3]["provider"])
su("update public.report_deliveries set link_expires_at = now() - interval '1 minute' where id = %s", [RD])
pv = act(None, """select status, workflow, provider, completed_on, outcome, site, snapshot, has_file
                    from public.report_preview(%s)""", [RTOK])
check("after 90 days it shows only who sent it (status expired), so the landlord can ask them",
      pv and pv[0][0] == "expired" and pv[0][2] == "Signed Sparks"
      and pv[0][1] is None and all(v is None for v in pv[0][3:]), str(pv))
refused("another team cannot send it again", X, "select public.resend_report(%s)", [RD], contains="not sent by your team")
RTOK2 = one(RO, "select token from public.resend_report(%s)", [RD])
check("'Send again' issues a new link", RTOK2 is not None and RTOK2 != RTOK)
check("…the old link stops working at once", act(None, "select status from public.report_preview(%s)", [RTOK]) == [])
check("…and the new one shows the report for another 90 days",
      act(None, "select status from public.report_preview(%s)", [RTOK2]) == [("ok",)]
      and su("select link_expires_at > now() + interval '89 days' from public.report_deliveries where id = %s", [RD])[0][0])
su("update public.report_deliveries set link_expires_at = now() - interval '1 minute' where id = %s", [RD])
KIM = user("kim@landlord.test")
TK = one(KIM, "select id from public.create_organisation('Kim''s rentals', 'landlord')")
act(KIM, "select public.claim_report(%s, %s)", [RTOK2, TK])
check("saving the report still works after the link has expired",
      su("select recipient_team_id from public.report_deliveries where id = %s", [RD])[0][0] == TK)
check("once saved, the link asks for a sign-in instead of showing it (status saved)",
      act(None, "select status, provider, snapshot from public.report_preview(%s)", [RTOK2])
      == [("saved", "Signed Sparks", None)])

# ── S. the pre-A4 security review: F1–F11 ──────────────────────────────────
# One block per finding. Each failed on the drafts at d4bfeb2 and passes with
# its fix. F5's reopen check and F6 follow the rules chosen for notes 1 and 6.

# F1 — a started visit keeps its check (kind), site (location_id) and team (team_id).
print("\n— Review F1: a started visit keeps its check, site and team")
F1U = user("f1-owner@review.test")
F1T = one(F1U, "select id from public.create_organisation('F1 AV Only', 'provider', 'av')")   # Free; AV is its only pack
_, F1_L1 = add_site(F1U, F1T, "F1 One")
_, F1_L2 = add_site(F1U, F1T, "F1 Two")
F1_V = start_visit(F1U, F1T, F1_L1, "maintenance")   # this month's one free inspection
refused("F1: (insert gate, for contrast) a Free AV team cannot start a VIC check", F1U,
        "insert into public.visits (team_id, location_id, kind) values (%s, %s, 'vic_electrical_safety')",
        [F1T, F1_L2], sqlstate="PT402")
refused("F1: …nor turn its AV visit into a VIC check by changing the kind", F1U,
        "update public.visits set kind = 'vic_electrical_safety' where id = %s", [F1_V], sqlstate="23514")
refused("F1: …nor move the month's one counted visit to another site to inspect that one uncounted", F1U,
        "update public.visits set location_id = %s where id = %s", [F1_L2, F1_V], sqlstate="23514")
F1T2 = one(F1U, "select id from public.create_organisation('F1 Second Team', 'provider', 'vic_rental')")
refused("F1: …nor move it into another of the person's teams", F1U,
        "update public.visits set team_id = %s where id = %s", [F1T2, F1_V])
act(F1U, """update public.visits set technician = 'Sam', kind = kind, location_id = location_id, team_id = team_id
             where id = %s""", [F1_V])
check("F1: an edit that sends the same check, site and team back still saves",
      su("select technician from public.visits where id = %s", [F1_V])[0][0] == "Sam")

# F2 — a team's join code is a credential, so it has to be too long to guess.
print("\n— Review F2: a team's join code cannot be guessed")
F2U = user("f2-owner@review.test")
F2T, F2_CODE = act(F2U, "select id, invite_code from public.create_organisation('F2 Co', 'provider', 'av')")[0]
check("F2: a new team's join code carries at least 60 bits (12 characters from a 32-letter alphabet)",
      len(F2_CODE) >= 12 and set(F2_CODE) <= set("ABCDEFGHJKLMNPQRSTUVWXYZ23456789"), F2_CODE)
F2N = user("f2-today@review.test")
F2_TODAY = one(F2N, "select invite_code from public.create_organisation('F2 Rentals', 'landlord')")
check("F2: …and so does a landlord account's", len(F2_TODAY) >= 12, F2_TODAY)
F2_SHORT = su("select count(*) from public.teams where length(invite_code) < 12")[0][0]
check("F2: …and no team that existed before is left on a 6-character code", F2_SHORT == 0, f"{F2_SHORT} short codes")
F2J = user("f2-joiner@review.test")
check("F2: the long code still joins (limits on, Pro team with a free seat)",
      su("update public.subscriptions set plan = 'pro', seats = 3 where team_id = %s", [F2T]) is None
      and one(F2J, "select public.join_team(%s)", [F2_CODE.lower()]).get("status") == "joined")

# F3 — "the address has to match" must not pass when the signed-in account has no address.
print("\n— Review F3: an account with no email address cannot claim a report or accept an invitation")
F3P = user("f3-provider@review.test")
F3TP = one(F3P, "select id from public.create_organisation('F3 Sparks', 'provider', 'vic_rental')")
su("update public.subscriptions set plan = 'pro' where team_id = %s", [F3TP])   # unlimited seats and visits
_, F3_L = add_site(F3P, F3TP, "F3 Rental")
F3_V = start_visit(F3P, F3TP, F3_L, "vic_smoke_alarm", completed=True)
F3_TOK = one(F3P, "select token from public.send_report(%s, 'owner@f3-landlord.test')", [F3_V])
F3_INV = one(F3P, "select token from public.create_invite(%s, 'colleague@f3-sparks.test')", [F3TP])
# Signed in, role authenticated, but auth.users.email is null: a phone or anonymous sign-in.
F3_NOMAIL = uuid.uuid4()
su("insert into auth.users (id, email) values (%s, null)", [F3_NOMAIL])
F3_TL = one(F3_NOMAIL, "select id from public.create_organisation('F3 Grabber', 'landlord')")
refused("F3: an account with no email address cannot save a report sent to someone else", F3_NOMAIL,
        "select public.claim_report(%s, %s)", [F3_TOK, F3_TL], contains="was sent to")
refused("F3: …nor accept an invitation sent to someone else", F3_NOMAIL,
        "select public.accept_invite(%s)", [F3_INV], contains="was sent to")
check("F3: …so the report is still waiting for its real recipient",
      su("select recipient_team_id is null from public.report_deliveries where token = %s", [F3_TOK])[0][0])

# F4 — a row hangs only off its own team's rows, for 0001's field data as well as 0007's tables.
print("\n— Review F4: rows hang only off their own team's rows")
F4A = user("f4-victim@review.test")
F4TA = one(F4A, "select id from public.create_organisation('F4 Victim', 'provider', 'av')")
F4_CA, F4_LA = add_site(F4A, F4TA, "F4 Victim", "Vic Client", "vic.client@f4.test")
F4_VA = start_visit(F4A, F4TA, F4_LA, "commissioning")
F4_FLOOR, F4_ROOM, F4_VR = uuid.uuid4(), uuid.uuid4(), uuid.uuid4()
act(F4A, "insert into public.floors (id, team_id, location_id, label) values (%s, %s, %s, 'Ground')", [F4_FLOOR, F4TA, F4_LA])
act(F4A, "insert into public.rooms (id, team_id, floor_id, name) values (%s, %s, %s, 'Boardroom')", [F4_ROOM, F4TA, F4_FLOOR])
act(F4A, "insert into public.visit_rooms (id, team_id, visit_id, room_id) values (%s, %s, %s, %s)",
    [F4_VR, F4TA, F4_VA, F4_ROOM])

F4X = user("f4-outsider@review.test")
F4TX = one(F4X, "select id from public.create_organisation('F4 Outsider', 'provider', 'av')")
su("update public.subscriptions set plan = 'pro' where team_id = %s", [F4TX])   # photos allowed
refused("F4: a member cannot start a visit at another team's site", F4X,
        "insert into public.visits (team_id, location_id, kind) values (%s, %s, 'maintenance')",
        [F4TX, F4_LA], sqlstate="42501")
refused("F4: …nor add a site under another team's client", F4X,
        "insert into public.locations (client_id, team_id, address, suburb) values (%s, %s, 'Anywhere', 'Richmond')",
        [F4_CA, F4TX], sqlstate="42501")
refused("F4: …nor write results into another team's visit", F4X,
        "insert into public.visit_rooms (team_id, visit_id) values (%s, %s)", [F4TX, F4_VA], sqlstate="42501")
refused("F4: …nor hang a photo record off another team's visit room", F4X,
        "insert into public.attachments (team_id, visit_room_id, storage_path) values (%s, %s, %s)",
        [F4TX, F4_VR, f"{F4TX}/f4.jpg"], sqlstate="42501")
check("F4: the victim's own writes are unaffected",
      su("select count(*) from public.visit_rooms where visit_id = %s and team_id = %s", [F4_VA, F4TA])[0][0] == 1)

# F5 — the import window takes old work, once: not open visits banked for later, not new dates.
print("\n— Review F5: the import window takes old work, not banked open visits or new dates")
F5U = user("f5-owner@review.test")
F5T = one(F5U, "select id from public.create_organisation('F5 Import', 'provider', 'vic_rental')")   # Free: 1 a month
F5_SITES = [add_site(F5U, F5T, f"F5 Bank {i}")[1] for i in range(3)]
act(F5U, "select public.open_import_window(%s)", [F5T])
F5_BANKED = [start_visit(F5U, F5T, lid, "vic_smoke_alarm", started_at=now - timedelta(days=40)) for lid in F5_SITES]
su("update public.teams set import_open_until = now() - interval '1 second' where id = %s", [F5T])   # it closes
act(F5U, "update public.visits set completed_at = now() where id = %s", [F5_BANKED[0]])
check("F5: an open visit brought in through the window counts when it is finished after the window has closed",
      usage(F5T)[1] == 1, str(usage(F5T)))
refused("F5: …so open visits banked in the window cannot all be finished uncounted later", F5U,
        "update public.visits set completed_at = now() where id = %s", [F5_BANKED[1]], sqlstate="PT402")

F5W = user("f5-dates@review.test")
F5TW = one(F5W, "select id from public.create_organisation('F5 Dates', 'provider', 'vic_rental')")
su("update public.subscriptions set plan = 'pro' where team_id = %s", [F5TW])   # no allowance in the way
_, F5W_L1 = add_site(F5W, F5TW, "F5 Future")
_, F5W_L2 = add_site(F5W, F5TW, "F5 Today")
F5W_TODAY = start_visit(F5W, F5TW, F5W_L2, "vic_smoke_alarm", completed=True)   # finished today, before the window
act(F5W, "select public.open_import_window(%s)", [F5TW])
refused("F5: even inside the window, a completion date in the future is refused", F5W,
        """insert into public.visits (team_id, location_id, kind, started_at, completed_at)
           values (%s, %s, 'vic_smoke_alarm', now() - interval '400 days', now() + interval '400 days')""",
        [F5TW, F5W_L1], contains="in the future", sqlstate="23514")
refused("F5: …and the window does not let anyone re-date a visit that was finished today", F5W,
        "update public.visits set completed_at = now() - interval '300 days' where id = %s", [F5W_TODAY],
        sqlstate="23514")
act(F5W, "update public.visits set completed_at = null where id = %s", [F5W_TODAY])
try:   # refused or ignored, either keeps today's date
    act(F5W, "update public.visits set completed_at = now() - interval '300 days' where id = %s", [F5W_TODAY])
except psycopg.Error:
    pass
check("F5: …not even by reopening it first: completing it again keeps today's date",
      su("select local_day(completed_at) = local_day(now()) from public.visits where id = %s", [F5W_TODAY])[0][0])
F5W_OLD = start_visit(F5W, F5TW, F5W_L1, "vic_electrical_safety", started_at=now - timedelta(days=400))
act(F5W, "update public.visits set completed_at = %s where id = %s", [now - timedelta(days=399), F5W_OLD])
check("F5: …while old work imported the way migrate.js does it (insert open, then complete) still goes in",
      su("select local_day(completed_at) < local_day(now()) - 300 from public.visits where id = %s", [F5W_OLD])[0][0])

# F6 and note 6 — a client's emailed opt-out sticks, and every click on the link works.
print("\n— Review F6 and note 6: a client's emailed opt-out sticks")
F6U = user("f6-owner@review.test")
F6T = one(F6U, "select id from public.create_organisation('F6 Sparks', 'provider', 'vic_rental')")
su("update public.subscriptions set plan = 'pro' where team_id = %s", [F6T])   # two checks this month
_, F6_L = add_site(F6U, F6T, "F6 Rental", "Lee", "lee@f6-landlord.test")
start_visit(F6U, F6T, F6_L, "vic_smoke_alarm", completed=True)
F6_ITEM, F6_TOK = su("select id, reminder_token from public.compliance_items where location_id = %s", [F6_L])[0]


def f6_notices():
    return su("select count(*) from public.team_notices where team_id = %s and kind = 'reminder_opt_out'", [F6T])[0][0]


act(None, "select * from public.reminder_opt_out(%s)", [F6_TOK])
refused("note 6: once the client opts out from the email, the team cannot switch the reminders back on", F6U,
        "update public.compliance_items set reminders_enabled = true where id = %s", [F6_ITEM],
        contains="turned these reminders off", sqlstate="23514")
for _col, _val in (("opted_out_at", None), ("opted_out_via", None), ("reminder_token", uuid.uuid4()),
                   ("last_reminded_at", None), ("last_visit_id", None)):
    refused(f"note 6: …nor rewrite {_col}, which belongs to the opt-out and the reminder job", F6U,
            f"update public.compliance_items set {_col} = %s where id = %s", [_val, F6_ITEM], sqlstate="42501")
act(None, "select * from public.reminder_opt_out(%s)", [F6_TOK])
check("F6: clicking again on reminders already off changes nothing and tells nobody twice", f6_notices() == 1,
      f"{f6_notices()} notices")
# Should the client opt back in, only the service role can clear the opt-out; after that the link works again.
su("update public.compliance_items set reminders_enabled = true, opted_out_via = null where id = %s", [F6_ITEM])
act(None, "select * from public.reminder_opt_out(%s)", [F6_TOK])
check("F6: …and with reminders back on, the next click switches them off and tells the electrician again",
      su("select reminders_enabled from public.compliance_items where id = %s", [F6_ITEM])[0][0] is False
      and f6_notices() == 2, f"{f6_notices()} notices")
_, F6_L2 = add_site(F6U, F6T, "F6 Second")
start_visit(F6U, F6T, F6_L2, "vic_smoke_alarm", completed=True)
F6_ITEM2 = su("select id from public.compliance_items where location_id = %s", [F6_L2])[0][0]
act(F6U, "update public.compliance_items set reminders_enabled = false where id = %s", [F6_ITEM2])
act(F6U, "update public.compliance_items set reminders_enabled = true where id = %s", [F6_ITEM2])
check("note 6: a check the team switched off itself, from the Due page, can be switched back on",
      su("select reminders_enabled from public.compliance_items where id = %s", [F6_ITEM2])[0][0] is True)


def _as_user(conn, uid):
    conn.execute("select set_config('request.jwt.claim.sub', %s, true)", [str(uid)])
    conn.execute("set local role authenticated")


# F7 — the invitation seat check has to queue on the plan row, like the membership one does.
print("\n— Review F7: two invitations for the last seat at the same moment")
F7U = user("f7-owner@review.test")
F7T = one(F7U, "select id from public.create_organisation('F7 Race', 'provider', 'av')")
su("update public.subscriptions set plan = 'pro', seats = 2 where team_id = %s", [F7T])   # the owner and one more
F7_C1 = psycopg.connect(DSN, autocommit=True)
F7_C2 = psycopg.connect(DSN, autocommit=True)
with F7_C1.transaction():
    _as_user(F7_C1, F7U)
    F7_C1.execute("select public.create_invite(%s, 'first@f7.test')", [F7T])
    # The first invitation is not committed yet when the second one arrives.
    try:
        with F7_C2.transaction():
            _as_user(F7_C2, F7U)
            F7_C2.execute("set local lock_timeout = '2s'")
            F7_C2.execute("select public.create_invite(%s, 'second@f7.test')", [F7T])
        F7_SECOND = "let through"
    except psycopg.Error as e:
        F7_SECOND = f"{e.sqlstate}: {str(e).splitlines()[0]}"
F7_C1.close()
F7_C2.close()
check("F7: the second invitation waits for the first instead of slipping past the seat count",
      F7_SECOND != "let through", F7_SECOND)
F7_PENDING = su("select count(*) from public.team_invites where team_id = %s and accepted_at is null", [F7T])[0][0]
check("F7: …so a team with one free seat has one invitation out, not two", F7_PENDING == 1, f"{F7_PENDING} pending")

# F8 — swapping the starter pack has to wait for a visit being started under it.
print("\n— Review F8: swapping the starter pack while its first visit is being saved")
F8U = user("f8-owner@review.test")
F8T = one(F8U, "select id from public.create_organisation('F8 Race', 'provider', 'vic_rental')")
_, F8_L = add_site(F8U, F8T, "F8 Rental")
F8_C1 = psycopg.connect(DSN, autocommit=True)
F8_C2 = psycopg.connect(DSN, autocommit=True)
with F8_C1.transaction():
    _as_user(F8_C1, F8U)
    F8_C1.execute("insert into public.visits (team_id, location_id, kind) values (%s, %s, 'vic_smoke_alarm')",
                  [F8T, F8_L])
    # The first visit under vic_rental is not committed yet when the swap arrives.
    try:
        with F8_C2.transaction():
            _as_user(F8_C2, F8U)
            F8_C2.execute("set local lock_timeout = '2s'")
            F8_C2.execute("select public.choose_starter_pack(%s, 'qld_electrical')", [F8T])
        F8_SWAP = "let through"
    except psycopg.Error as e:
        F8_SWAP = f"{e.sqlstate}: {str(e).splitlines()[0]}"
F8_C1.close()
F8_C2.close()
check("F8: the swap waits for the visit being saved under the old pack instead of slipping past it",
      F8_SWAP != "let through", F8_SWAP)
F8_PACKS = [r[0] for r in su("select pack_id from public.team_packs where team_id = %s", [F8T])]
check("F8: …so the team still holds the pack its visit was started under", F8_PACKS == ["vic_rental"], str(F8_PACKS))

# F9 — the plan helpers answer for any team id they are given, so outsiders must not call them.
print("\n— Review F9: another team's plan and packs are not for outsiders to read")
F9A = user("f9-target@review.test")
F9TA = one(F9A, "select id from public.create_organisation('F9 Target', 'provider', 'vic_rental')")
F9X = user("f9-curious@review.test")
one(F9X, "select id from public.create_organisation('F9 Curious', 'provider', 'av')")
for _fn, _args in (("team_is_pro(%s)", [F9TA]), ("team_has_pack(%s, 'vic_rental')", [F9TA]),
                   ("team_seat_limit(%s)", [F9TA]), ("team_visit_limit(%s)", [F9TA])):
    refused(f"F9: an outsider cannot ask {_fn.split('(')[0]}() about another team", F9X,
            f"select public.{_fn}", _args, sqlstate="42501")
F9_EV = f"{F9TA}/{uuid.uuid4()}/p.jpg"
refused("F9: (unchanged) a Free team still cannot upload evidence", F9A,
        "insert into storage.objects (bucket_id, name) values ('evidence', %s)", [F9_EV], sqlstate="42501")
refused("F9: (unchanged) …nor record a photo", F9A,
        "insert into public.attachments (team_id, storage_path) values (%s, %s)", [F9TA, F9_EV], sqlstate="PT402")
su("update public.subscriptions set plan = 'pro' where team_id = %s", [F9TA])
act(F9A, "insert into storage.objects (bucket_id, name) values ('evidence', %s)", [F9_EV])
act(F9A, "insert into public.attachments (team_id, storage_path) values (%s, %s)", [F9TA, F9_EV])
check("F9: (unchanged) …and a Pro team still uploads a photo and records it", True)

# F10 — the reports folder is undeletable, so it takes report PDFs and nothing else.
print("\n— Review F10: the reports folder takes report PDFs only")
F10U = user("f10-owner@review.test")
F10T = one(F10U, "select id from public.create_organisation('F10 Free', 'provider', 'vic_rental')")
refused("F10: a Free team cannot use its undeletable reports folder for photos or other files", F10U,
        "insert into storage.objects (bucket_id, name) values ('reports', %s)", [f"{F10T}/site-photo.jpg"],
        sqlstate="42501")
act(F10U, "insert into storage.objects (bucket_id, name) values ('reports', %s)", [f"{F10T}/{uuid.uuid4()}.pdf"])
check("F10: …while a report PDF, named as step D2 names it, still uploads", True)

# F11 — privileges are the second lock on every table, the 0001-0005 ones included.
print("\n— Review F11: anon holds no table privileges, so RLS is never the only lock")
F11_ANON = su("""select coalesce(string_agg(c.relname, ', ' order by c.relname), '')
                   from pg_class c join pg_namespace n on n.oid = c.relnamespace
                  where n.nspname = 'public' and c.relkind = 'r'
                    and (has_table_privilege('anon', c.oid, 'select') or has_table_privilege('anon', c.oid, 'insert')
                         or has_table_privilege('anon', c.oid, 'update') or has_table_privilege('anon', c.oid, 'delete'))""")[0][0]
check("F11: anon holds no privilege on any public table", F11_ANON == "", F11_ANON)
F11_PROBE = su("""select has_table_privilege('authenticated', 'public.email_probe_log', 'select')
                      or has_table_privilege('authenticated', 'public.email_probe_log', 'insert')""")[0][0]
check("F11: …and authenticated holds none on the probe log that 0004 says it is never granted", F11_PROBE is False)

# ── T. the review's notes, as decided ──────────────────────────────────────

# Note 1 — reopening a finished visit is for corrections: completing it again keeps its first completion date.
print("\n— Review note 1: a reopened visit keeps the date it was first completed")
N1U = user("n1-owner@review.test")
N1T = one(N1U, "select id from public.create_organisation('N1 Sparks', 'provider', 'vic_rental')")   # Free: 1 a month
_, N1_L = add_site(N1U, N1T, "N1 Rental")
N1_V = start_visit(N1U, N1T, N1_L, "vic_smoke_alarm", completed=True)   # this month's one inspection
check("note 1: completing a visit records when it was first completed",
      su("select first_completed_at = completed_at from public.visits where id = %s", [N1_V])[0][0])
# Make it last year's check (the superuser, triggers off).
su_raw("""update public.visits set started_at = now() - interval '370 days', completed_at = now() - interval '365 days',
                 first_completed_at = now() - interval '365 days' where id = %s""", [N1_V])
su_raw("""update public.compliance_items set last_done_on = (now() - interval '365 days')::date,
                 next_due_on = (now() - interval '365 days' + interval '12 months')::date where location_id = %s""", [N1_L])


def n1_state():
    return su("""select v.completed_at, c.next_due_on from public.visits v
                 join public.compliance_items c on c.location_id = v.location_id where v.id = %s""", [N1_V])[0]


N1_BEFORE = n1_state()
refused("note 1: (for contrast) with this month's inspection used, a new visit at the rental is refused", N1U,
        "insert into public.visits (team_id, location_id, kind) values (%s, %s, 'vic_smoke_alarm')", [N1T, N1_L],
        sqlstate="PT402")
act(N1U, "update public.visits set completed_at = null where id = %s", [N1_V])
act(N1U, "update public.visits set completed_at = now() where id = %s", [N1_V])
N1_AFTER = n1_state()
check("note 1: reopening last year's check and completing it again keeps last year's date",
      N1_AFTER[0] == N1_BEFORE[0], f"{N1_BEFORE} -> {N1_AFTER}")
check("note 1: …so the rental's due date does not move on", N1_AFTER[1] == N1_BEFORE[1], f"{N1_BEFORE} -> {N1_AFTER}")
check("note 1: …and a report sent from it again carries last year's date",
      one(N1U, "select completed_on from public.send_report(%s, 'owner@n1.test')", [N1_V])
      == su("select public.local_day(%s)", [N1_BEFORE[0]])[0][0])
refused("note 1: a completion date recorded more than 7 days ago cannot be changed directly", N1U,
        "update public.visits set completed_at = now() where id = %s", [N1_V],
        contains="can no longer be changed", sqlstate="23514")
try:   # refused or ignored, either keeps the record
    act(N1U, "update public.visits set first_completed_at = now() where id = %s", [N1_V])
except psycopg.Error:
    pass
check("note 1: …and when it was first completed is the database's to keep, not the app's",
      su("select first_completed_at from public.visits where id = %s", [N1_V])[0][0] == N1_BEFORE[0])

# F5, tightened — inside the window, a visit started in the last 7 days is today's work.
print("\n— Review F5, tightened: inside the import window only old work is old work")
W5U = user("w5-owner@review.test")
W5T = one(W5U, "select id from public.create_organisation('W5 Sparks', 'provider', 'vic_rental')")
su("update public.subscriptions set plan = 'pro' where team_id = %s", [W5T])
_, W5_L1 = add_site(W5U, W5T, "W5 Today")
_, W5_L2 = add_site(W5U, W5T, "W5 Old")
act(W5U, "select public.open_import_window(%s)", [W5T])
W5_V = start_visit(W5U, W5T, W5_L1, "vic_smoke_alarm")
refused("F5: inside the window, a visit started today still cannot be completed months ago", W5U,
        "update public.visits set completed_at = now() - interval '300 days' where id = %s", [W5_V], sqlstate="23514")
refused("no visit ends before it began, old work in the window included", W5U,
        """insert into public.visits (team_id, location_id, kind, started_at, completed_at)
           values (%s, %s, 'vic_smoke_alarm', now() - interval '400 days', now() - interval '500 days')""",
        [W5T, W5_L2], contains="before its start", sqlstate="23514")
su("update public.teams set import_open_until = now() - interval '1 second' where id = %s", [W5T])
refused("…nor today's work, by more than an hour's difference between two devices' clocks", W5U,
        "update public.visits set completed_at = now() - interval '2 hours' where id = %s", [W5_V],
        contains="before its start", sqlstate="23514")
# A row from before 0006 whose dates are out of order (a device with a wrong clock, say).
su_raw("update public.visits set completed_at = started_at - interval '1 day' where id = %s", [W5_V])
act(W5U, "update public.visits set technician = 'Sam', started_at = started_at, completed_at = completed_at where id = %s",
    [W5_V])
check("…while a visit already out of order still takes every other edit, the app re-sending its dates",
      su("select technician from public.visits where id = %s", [W5_V])[0][0] == "Sam")

# Note 4 — the grace clock survives a webhook that writes every column.
print("\n— Review note 4: the 7-day grace cannot be restarted or stretched by the webhook")
N4U = user("n4-owner@review.test")
N4T = one(N4U, "select id from public.create_organisation('N4 Billing', 'provider', 'av')")
su("update public.subscriptions set plan = 'pro', status = 'past_due' where team_id = %s", [N4T])


def n4_since():
    return su("select past_due_since from public.subscriptions where team_id = %s", [N4T])[0][0]


N4_FIRST = n4_since()
su("update public.subscriptions set status = 'past_due', past_due_since = null where team_id = %s", [N4T])
check("note 4: writing past_due_since empty while still past due keeps the first date", n4_since() == N4_FIRST)
su("update public.subscriptions set past_due_since = now() + interval '3 days' where team_id = %s", [N4T])
check("note 4: …and a later date cannot stretch the 7 days", n4_since() == N4_FIRST)
su("update public.subscriptions set past_due_since = %s where team_id = %s", [N4_FIRST - timedelta(days=2), N4T])
check("note 4: …while the webhook can still set an earlier one, from the failed invoice",
      n4_since() == N4_FIRST - timedelta(days=2))

# Note 5 — who signed off, and when it was saved, are the database's.
print("\n— Review note 5: the database records who signed off, and when")
N5U = user("n5-owner@review.test")
N5T = one(N5U, "select id from public.create_organisation('N5 Sparks', 'provider', 'vic_rental')")
_, N5_L = add_site(N5U, N5T, "N5 Rental")
N5_V = start_visit(N5U, N5T, N5_L, "vic_electrical_safety")
act(N5U, "update public.visits set signoff = %s where id = %s",
    [json.dumps({"technician": "Sam", "signature": "M0 0", "signed_by": str(uuid.uuid4()),
                 "recorded_at": "2020-01-01T00:00:00Z"}), N5_V])
N5_SO = su("select signoff from public.visits where id = %s", [N5_V])[0][0]
check("note 5: the sign-off records who was signed in, over anything the app sent",
      N5_SO.get("signed_by") == str(N5U), str(N5_SO))
check("note 5: …and when it was saved", "recorded_at" in N5_SO and datetime.fromisoformat(N5_SO["recorded_at"]) > now - timedelta(hours=1),
      str(N5_SO))
check("note 5: …and fills in the signing time if the app left it out", N5_SO.get("signed_at") is not None, str(N5_SO))
refused("note 5: a sign-off dated before the visit started is refused", N5U,
        "update public.visits set signoff = %s where id = %s",
        [json.dumps({"technician": "Sam", "signed_at": (now - timedelta(days=3)).isoformat()}), N5_V],
        contains="sign-off time", sqlstate="23514")
refused("note 5: …as is one dated in the future", N5U,
        "update public.visits set signoff = %s where id = %s",
        [json.dumps({"technician": "Sam", "signed_at": (now + timedelta(days=1)).isoformat()}), N5_V],
        contains="sign-off time", sqlstate="23514")

# Note 8 — a sent report is work under the starter pack, even once its visit is deleted.
print("\n— Review note 8: a sent report keeps the starter pack fixed")
N8U = user("n8-owner@review.test")
N8T = one(N8U, "select id from public.create_organisation('N8 Sparks', 'provider', 'vic_rental')")
_, N8_L = add_site(N8U, N8T, "N8 Rental")
N8_V = start_visit(N8U, N8T, N8_L, "vic_smoke_alarm", completed=True)
act(N8U, "select public.send_report(%s, 'owner@n8.test')", [N8_V])
act(N8U, "delete from public.visits where id = %s", [N8_V])
refused("note 8: deleting the visit does not free the starter pack once its report has gone out", N8U,
        "select public.choose_starter_pack(%s, 'qld_electrical')", [N8T], contains="cannot be swapped",
        sqlstate="PT402")

# Note 9 — a saved report stays saved if the account it was saved to is deleted.
print("\n— Review note 9: deleting the landlord's account does not reopen the report's link")
N9U = user("n9-provider@review.test")
N9T = one(N9U, "select id from public.create_organisation('N9 Sparks', 'provider', 'vic_rental')")
_, N9_L = add_site(N9U, N9T, "N9 Rental")
N9_V = start_visit(N9U, N9T, N9_L, "vic_smoke_alarm", completed=True)
N9_TOK = one(N9U, "select token from public.send_report(%s, 'pat@n9-landlord.test')", [N9_V])
N9L = user("pat@n9-landlord.test")
N9TL = one(N9L, "select id from public.create_organisation('Pat''s rentals', 'landlord')")
act(N9L, "select public.claim_report(%s, %s)", [N9_TOK, N9TL])
act(N9L, "delete from public.teams where id = %s", [N9TL])
check("note 9: the link still says saved, with no content, after the landlord's account is deleted",
      act(None, "select status, snapshot from public.report_preview(%s)", [N9_TOK]) == [("saved", None)])

# Note 11 — a pack the team already holds cannot also become its starter.
print("\n— Review note 11: choosing a pack the team already holds")
N11U = user("n11-owner@review.test")
N11T = one(N11U, "select id from public.create_organisation('N11 Sparks', 'provider', 'vic_rental')")
su("insert into public.team_packs (team_id, pack_id, source) values (%s, 'av', 'addon')", [N11T])   # the webhook
refused("note 11: a pack held as an add-on cannot also be chosen as the starter", N11U,
        "select public.choose_starter_pack(%s, 'av')", [N11T], contains="already has")
check("note 11: …so the team keeps its starter",
      su("select pack_id from public.team_packs where team_id = %s and source = 'starter'", [N11T]) == [("vic_rental",)])

# ── U. step A3b: the re-check of 41f7cc7 (R1–R7) and the cases found checking it ──
# R6 re-runs both drafts and R7 re-runs 0006 on its own, so they come last.


def r_age_visit(vid, days):
    """As if `days` had passed for this visit: every timestamp on its row moves back by that much
    (the superuser, triggers off). Every timestamptz column but updated_at, so whatever a fix adds
    to record when something happened moves with the rest."""
    cols = [r[0] for r in su("""select column_name from information_schema.columns
                                 where table_schema = 'public' and table_name = 'visits'
                                   and data_type = 'timestamp with time zone' and column_name <> 'updated_at'
                                 order by column_name""")]
    su_raw("update public.visits set " + ", ".join(f"{c} = {c} - make_interval(days => %s)" for c in cols)
           + " where id = %s", [days] * len(cols) + [vid])


# R1 — a completion date can be corrected for 7 days from when it was first recorded, not from its latest correction.
print("\n— Re-check R1: the 7-day correction window does not slide")
R1U = user("r1-owner@recheck.test")
R1T = one(R1U, "select id from public.create_organisation('R1 Sparks', 'provider', 'vic_rental')")   # Free: 1 a month
_, R1_L = add_site(R1U, R1T, "R1 Rental")
R1_V = start_visit(R1U, R1T, R1_L, "vic_smoke_alarm", completed=True)   # this month's one inspection
r_age_visit(R1_V, 6)
act(R1U, "update public.visits set completed_at = now() where id = %s", [R1_V])
check("R1: (for contrast) six days after it was first completed, the completion date can still be corrected",
      su("select completed_at > now() - interval '1 minute' from public.visits where id = %s", [R1_V])[0][0])
r_age_visit(R1_V, 6)   # twelve days after the first completion, six after the correction
refused("R1: twelve days after it was first completed, it cannot be moved again by correcting it every few days", R1U,
        "update public.visits set completed_at = now() where id = %s", [R1_V], sqlstate="23514")

# R2 — a client's emailed opt-out survives the check being deleted and made again.
print("\n— Re-check R2: an emailed opt-out survives deleting and re-adding the check")
R2U = user("r2-owner@recheck.test")
R2T = one(R2U, "select id from public.create_organisation('R2 Sparks', 'provider', 'vic_rental')")
su("update public.subscriptions set plan = 'pro' where team_id = %s", [R2T])   # no allowance in the way
R2_CID, R2_L = add_site(R2U, R2T, "R2 Rental", "Robin", "robin@r2-landlord.test")
start_visit(R2U, R2T, R2_L, "vic_smoke_alarm", completed=True)
R2_ITEM, R2_TOK = su("select id, reminder_token from public.compliance_items where location_id = %s", [R2_L])[0]
act(None, "select * from public.reminder_opt_out(%s)", [R2_TOK])


def r2_reminders(lid=None):
    return su("""select reminders_enabled from public.compliance_items
                  where location_id = %s and obligation = 'vic_smoke_alarm'""", [lid or R2_L])


refused("R2: (for contrast) the team cannot switch the client's reminders back on", R2U,
        "update public.compliance_items set reminders_enabled = true where id = %s", [R2_ITEM], sqlstate="23514")
act(R2U, "delete from public.compliance_items where id = %s", [R2_ITEM])
act(R2U, """insert into public.compliance_items (team_id, location_id, obligation, label, satisfied_by, interval_months)
            values (%s, %s, 'vic_smoke_alarm', 'Smoke alarm safety check', 'vic_smoke_alarm', 12)""", [R2T, R2_L])
check("R2: deleted and added again after the client opted out, the check comes back with its reminders off",
      r2_reminders() == [(False,)], str(r2_reminders()))
act(R2U, "delete from public.compliance_items where location_id = %s", [R2_L])
start_visit(R2U, R2T, R2_L, "vic_smoke_alarm", completed=True)   # the next visit makes the check again
check("R2: …and so does the one the next completed visit makes", r2_reminders() == [(False,)], str(r2_reminders()))
# Further than the re-check's own fix: the opt-out belongs to the person, not to the site's row.
act(R2U, "delete from public.locations where id = %s", [R2_L])
R2_L2 = add_location(R2U, R2T, R2_CID, "R2 Rental St")   # the same address again
start_visit(R2U, R2T, R2_L2, "vic_smoke_alarm", completed=True)
check("A3b: a site deleted and added back at the same address keeps the client's opt-out",
      r2_reminders(R2_L2) == [(False,)], str(r2_reminders(R2_L2)))
act(R2U, "update public.clients set contact_email = 'new.owner@r2-landlord.test' where id = %s", [R2_CID])
act(R2U, "delete from public.compliance_items where location_id = %s", [R2_L2])
start_visit(R2U, R2T, R2_L2, "vic_smoke_alarm", completed=True)
check("A3b: …while a new contact there, who has not opted out, gets reminders",
      r2_reminders(R2_L2) == [(True,)], str(r2_reminders(R2_L2)))

# R3 — sending back the sign-off the app holds is not a new sign-off.
print("\n— Re-check R3: re-sending the sign-off the app holds keeps who signed it")
R3A = user("r3-sam@recheck.test")
R3T, R3_CODE = act(R3A, "select id, invite_code from public.create_organisation('R3 Sparks', 'provider', 'vic_rental')")[0]
su("update public.subscriptions set plan = 'pro' where team_id = %s", [R3T])   # room for a second member
R3B = user("r3-pat@recheck.test")
act(R3B, "select public.join_team(%s)", [R3_CODE])
_, R3_L = add_site(R3A, R3T, "R3 Rental")
R3_V = start_visit(R3A, R3T, R3_L, "vic_electrical_safety")
# As the browser writes it: toISOString() ends in Z.
R3_SO = {"technician": "Sam Sparks", "licence_number": "REC-1",
         "signed_at": datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z"),
         "signature": "M0 0 L1 1"}
act(R3A, "update public.visits set signoff = %s, completed_at = now() where id = %s", [json.dumps(R3_SO), R3_V])
R3_FIRST = su("select signoff from public.visits where id = %s", [R3_V])[0][0]
# Pat, in the office, fixes the technician's name; the app sends the visit's fields back as it holds them.
act(R3B, "update public.visits set technician = 'Sam S.', signoff = %s where id = %s", [json.dumps(R3_SO), R3_V])
R3_AFTER = su("select signoff from public.visits where id = %s", [R3_V])[0][0]
check("R3: the sign-off still says Sam signed it, recorded when Sam saved it",
      R3_AFTER.get("signed_by") == str(R3A) and R3_AFTER.get("recorded_at") == R3_FIRST.get("recorded_at"),
      f"signed_by {'Pat' if R3_AFTER.get('signed_by') == str(R3B) else R3_AFTER.get('signed_by')}, "
      f"recorded_at {R3_FIRST.get('recorded_at')} -> {R3_AFTER.get('recorded_at')}")
R3_NEW = dict(R3_SO, technician="Pat Jones", signature="M2 2 L3 3")
act(R3B, "update public.visits set signoff = %s where id = %s", [json.dumps(R3_NEW), R3_V])
check("R3: …while a sign-off that really changes is stamped as whoever saved it",
      su("select signoff ->> 'signed_by' from public.visits where id = %s", [R3_V])[0][0] == str(R3B))

# R4 — a visit never ends before it began, completing a reopened visit included.
print("\n— Re-check R4: completing a reopened visit cannot end it before it began")
R4U = user("r4-owner@recheck.test")
R4T = one(R4U, "select id from public.create_organisation('R4 Sparks', 'provider', 'vic_rental')")
_, R4_L = add_site(R4U, R4T, "R4 Rental")
R4_V = start_visit(R4U, R4T, R4_L, "vic_smoke_alarm", completed=True)
r_age_visit(R4_V, 3)   # finished three days ago
act(R4U, "update public.visits set completed_at = null where id = %s", [R4_V])   # reopened
try:   # either step may be the one refused
    act(R4U, "update public.visits set started_at = now() where id = %s", [R4_V])
    act(R4U, "update public.visits set completed_at = now() where id = %s", [R4_V])
    R4_STEPS = "both saved"
except psycopg.Error as e:
    R4_STEPS = f"{e.sqlstate}: {str(e).splitlines()[0]}"
R4_ROW = su("""select started_at, completed_at,
                      completed_at is null or completed_at >= started_at - interval '1 hour'
                 from public.visits where id = %s""", [R4_V])[0]
check("R4: a reopened visit given today's start cannot be completed back on its old date, before that start",
      R4_ROW[2], f"{R4_STEPS}; started {R4_ROW[0]}, completed {R4_ROW[1]}")
# A visit from before 0006 whose dates were out of order all along (a device with a wrong clock).
L4U = user("l4-owner@recheck.test")
L4T = one(L4U, "select id from public.create_organisation('L4 AV', 'provider', 'av')")
su("update public.subscriptions set plan = 'pro' where team_id = %s", [L4T])
_, L4_L = add_site(L4U, L4T, "L4 Office")
L4_V = start_visit(L4U, L4T, L4_L, "maintenance")
su_raw("""update public.visits set completed_at = started_at - interval '1 day',
                 first_completed_at = started_at - interval '1 day',
                 completion_recorded_at = started_at - interval '1 day' where id = %s""", [L4_V])
act(L4U, "update public.visits set completed_at = null where id = %s", [L4_V])
try:
    act(L4U, "update public.visits set completed_at = now() where id = %s", [L4_V])
    L4_CLOSE = "closed"
except psycopg.Error as e:
    L4_CLOSE = f"{e.sqlstate}: {str(e).splitlines()[0]}"
check("A3b: …while a visit out of order from before 0006, once reopened, can still be closed again",
      L4_CLOSE == "closed"
      and su("select completed_at = first_completed_at from public.visits where id = %s", [L4_V])[0][0], L4_CLOSE)

# R5 — the column grant on compliance_items still lets the app save a check the way it saves rooms: with an upsert.
print("\n— Re-check R5: a hand-entered check saves with an upsert, as visit rooms do")
R5U = user("r5-landlord@recheck.test")
R5T = one(R5U, "select id from public.create_organisation('R5 Rentals', 'landlord')")
_, R5_L = add_site(R5U, R5T, "R5 House")
_, R5_L2 = add_site(R5U, R5T, "R5 Other House")
# What PostgREST sends for .upsert(row, { onConflict: 'location_id,obligation' }): every column of the row in the SET.
R5_SQL = """insert into public.compliance_items (team_id, location_id, obligation, label, interval_months, last_done_on)
            values (%s, %s, 'gas_safety', 'Gas safety check', 24, %s)
            on conflict (location_id, obligation) do update
               set team_id = excluded.team_id, location_id = excluded.location_id, obligation = excluded.obligation,
                   label = excluded.label, interval_months = excluded.interval_months,
                   last_done_on = excluded.last_done_on"""


def r5_save(done_on):
    try:
        act(R5U, R5_SQL, [R5T, R5_L, done_on])
        return "saved"
    except psycopg.Error as e:
        return f"{e.sqlstate}: {str(e).splitlines()[0]}"


R5_FIRST = r5_save("2026-03-01")    # nothing there yet: it inserts
R5_SECOND = r5_save("2026-09-01")   # there now: it updates
check("R5: saving a new check with an upsert works", R5_FIRST == "saved", R5_FIRST)
check("R5: …and saving it again does too", R5_SECOND == "saved"
      and su("select last_done_on from public.compliance_items where location_id = %s and obligation = 'gas_safety'",
             [R5_L]) == [(date(2026, 9, 1),)], R5_SECOND)
act(R5U, """insert into public.compliance_items (team_id, location_id, obligation, label, interval_months)
            values (%s, %s, 'electrical', 'Electrical check', 24) on conflict do nothing""", [R5T, R5_L])
refused("R5: (unchanged) …while a check still cannot be moved to another property", R5U,
        "update public.compliance_items set location_id = %s where location_id = %s and obligation = 'electrical'",
        [R5_L2, R5_L])
S5U = user("s5-owner@recheck.test")
S5T = one(S5U, "select id from public.create_organisation('S5 Sparks', 'provider', 'vic_rental')")
_, S5_L = add_site(S5U, S5T, "S5 Rental")
start_visit(S5U, S5T, S5_L, "vic_electrical_safety", completed=True)
S5_ITEM = su("select id from public.compliance_items where location_id = %s", [S5_L])[0][0]
refused("A3b: a legal check cannot be set to move on with another kind of visit, a cheap custom one say", S5U,
        "update public.compliance_items set satisfied_by = 'custom' where id = %s", [S5_ITEM],
        contains="its own kind", sqlstate="23514")
try:
    act(S5U, "update public.compliance_items set satisfied_by = null where id = %s", [S5_ITEM])
    act(S5U, "update public.compliance_items set satisfied_by = 'vic_electrical_safety' where id = %s", [S5_ITEM])
    S5_BACK = "saved"
except psycopg.Error as e:
    S5_BACK = f"{e.sqlstate}: {str(e).splitlines()[0]}"
check("A3b: …while clearing it, or setting it back to its own kind, is allowed",
      S5_BACK == "saved"
      and su("select satisfied_by from public.compliance_items where id = %s", [S5_ITEM])[0][0] == "vic_electrical_safety",
      S5_BACK)

# Item 8 — inside the import window, today's work still counts.
print("\n— A3b item 8: inside the import window, today's work still counts")
I8U = user("i8-owner@recheck.test")
I8T = one(I8U, "select id from public.create_organisation('I8 Sparks', 'provider', 'vic_rental')")   # Free: 1 a month
I8_SITES = [add_site(I8U, I8T, f"I8 Site {i}")[1] for i in range(3)]
act(I8U, "select public.open_import_window(%s)", [I8T])
I8_LAST_MONTH = now - timedelta(days=40)
I8_OLD = start_visit(I8U, I8T, I8_SITES[0], "vic_smoke_alarm", started_at=I8_LAST_MONTH)
act(I8U, "update public.visits set completed_at = %s where id = %s", [I8_LAST_MONTH + timedelta(hours=2), I8_OLD])
check("A3b: old work imported the way migrate.js does it (open, then completed with its old date) is history",
      usage(I8T)[1] == 0, str(usage(I8T)))
I8_NOW = start_visit(I8U, I8T, I8_SITES[1], "vic_smoke_alarm", started_at=I8_LAST_MONTH)
act(I8U, "update public.visits set completed_at = now() where id = %s", [I8_NOW])
check("A3b: a visit said to have started last month but finished today counts, window open or not",
      usage(I8T)[1] == 1, str(usage(I8T)))
refused("A3b: …so on Free the window cannot bring in a second one like it this month", I8U,
        """insert into public.visits (team_id, location_id, kind, started_at, completed_at)
           values (%s, %s, 'vic_smoke_alarm', %s, now())""", [I8T, I8_SITES[2], I8_LAST_MONTH], sqlstate="PT402")

# Item 9 — clients, sites, floors and rooms stay in their team.
print("\n— A3b item 9: clients, sites, floors and rooms stay in the team they were made in")
T9U = user("t9-owner@recheck.test")
T9A = one(T9U, "select id from public.create_organisation('T9 One', 'provider', 'av')")
T9B = one(T9U, "select id from public.create_organisation_for_pro('T9 Two', 'provider', 'av', '', null, '{}')")   # a second AV team (D11)
T9_C, T9_L = add_site(T9U, T9A, "T9 Client")
T9_C2, _ = add_site(T9U, T9B, "T9 Other")
T9_F, T9_R = uuid.uuid4(), uuid.uuid4()
act(T9U, "insert into public.floors (id, team_id, location_id, label) values (%s, %s, %s, 'Ground')", [T9_F, T9A, T9_L])
act(T9U, "insert into public.rooms (id, team_id, floor_id, name) values (%s, %s, %s, 'Boardroom')", [T9_R, T9A, T9_F])
refused("A3b: a member of two teams cannot move a client into the other team", T9U,
        "update public.clients set team_id = %s where id = %s", [T9B, T9_C], contains="stays in the team", sqlstate="23514")
refused("A3b: …nor a site, even with a client of the other team as its new parent", T9U,
        "update public.locations set team_id = %s, client_id = %s where id = %s", [T9B, T9_C2, T9_L],
        contains="stays in the team", sqlstate="23514")
for _table, _row in (("floors", T9_F), ("rooms", T9_R)):
    refused(f"A3b: …nor one of its {_table}", T9U, f"update public.{_table} set team_id = %s where id = %s",
            [T9B, _row], contains="stays in the team", sqlstate="23514")

# S1–S3, from the re-check of f755155.

# S1 — a reopened visit cannot be given a new start and completed in the same write, ending before it began.
print("\n— Re-check S1: moving the start and completing a reopened visit in one write keeps it in order")
S1U = user("s1-owner@recheck2.test")
S1T = one(S1U, "select id from public.create_organisation('S1 Sparks', 'provider', 'vic_rental')")
su("update public.subscriptions set plan = 'pro' where team_id = %s", [S1T])   # two visits this month
_, S1_L = add_site(S1U, S1T, "S1 Rental")
S1_V = start_visit(S1U, S1T, S1_L, "vic_smoke_alarm", completed=True)
r_age_visit(S1_V, 3)   # finished three days ago
act(S1U, "update public.visits set completed_at = null where id = %s", [S1_V])   # reopened
try:
    act(S1U, "update public.visits set started_at = now(), completed_at = now() where id = %s", [S1_V])
    S1_STEP = "saved"
except psycopg.Error as e:
    S1_STEP = f"{e.sqlstate}: {str(e).splitlines()[0]}"
S1_ROW = su("""select started_at, completed_at,
                      completed_at is null or completed_at >= started_at - interval '1 hour'
                 from public.visits where id = %s""", [S1_V])[0]
check("S1: one write that gives a reopened visit today's start and completes it does not leave it ending before it began",
      S1_ROW[2], f"{S1_STEP}; started {S1_ROW[0]}, completed {S1_ROW[1]}")
# A visit from before 0006 whose dates were out of order all along still closes once reopened (the reason A3b
# dropped the restore path's own order check).
S1_OLD = start_visit(S1U, S1T, add_site(S1U, S1T, "S1 Legacy")[1], "vic_smoke_alarm")
su_raw("""update public.visits set completed_at = started_at - interval '1 day', first_completed_at = started_at - interval '1 day'
           where id = %s""", [S1_OLD])
act(S1U, "update public.visits set completed_at = null where id = %s", [S1_OLD])
act(S1U, "update public.visits set completed_at = now() where id = %s", [S1_OLD])
check("S1: (unchanged) …while a visit out of order since before 0006 still closes once reopened",
      su("select completed_at is not null from public.visits where id = %s", [S1_OLD])[0][0])

# S2 — a check moves on only with its own kind of visit, however the check was made.
print("\n— Re-check S2: a check added by hand cannot be set to move on with another kind of visit")
S2U = user("s2-owner@recheck2.test")
S2T = one(S2U, "select id from public.create_organisation('S2 Sparks', 'provider', 'vic_rental')")
su("update public.subscriptions set plan = 'pro' where team_id = %s", [S2T])   # no allowance in the way
_, S2_L = add_site(S2U, S2T, "S2 Rental")
refused("S2: a legal check cannot be added already set to move on with a cheap custom visit", S2U,
        """insert into public.compliance_items (team_id, location_id, obligation, label, satisfied_by, interval_months)
           values (%s, %s, 'vic_electrical_safety', 'Electrical safety check', 'custom', 24)""", [S2T, S2_L],
        contains="its own kind", sqlstate="23514")
S2_DUE = su("""select next_due_on from public.compliance_items
                where location_id = %s and obligation = 'vic_electrical_safety'""", [S2_L])
start_visit(S2U, S2T, S2_L, "custom", completed=True)
check("S2: …so a custom visit does not move the legal check on",
      su("""select next_due_on from public.compliance_items
             where location_id = %s and obligation = 'vic_electrical_safety'""", [S2_L]) == S2_DUE,
      str(su("select obligation, satisfied_by, last_done_on, next_due_on from public.compliance_items where location_id = %s",
             [S2_L])))
act(S2U, """insert into public.compliance_items (team_id, location_id, obligation, label, interval_months, last_done_on)
            values (%s, %s, 'gas_safety', 'Gas safety check', 24, '2026-03-01')""", [S2T, S2_L])
check("S2: (unchanged) …while a check added by hand with no visit kind still goes in",
      su("select count(*) from public.compliance_items where location_id = %s and obligation = 'gas_safety'", [S2_L])[0][0] == 1)

# S3 — "the same address", for an opt-out, is the same however its spaces are typed.
print("\n— Re-check S3: a site added back at the same address keeps the opt-out, however the spaces are typed")
S3U = user("s3-owner@recheck2.test")
S3T = one(S3U, "select id from public.create_organisation('S3 Sparks', 'provider', 'vic_rental')")
su("update public.subscriptions set plan = 'pro' where team_id = %s", [S3T])   # no allowance in the way
S3_C, S3_L = add_site(S3U, S3T, "S3 Rental", "Sky", "sky@s3-landlord.test")   # at 'S3 Rental St', Richmond
start_visit(S3U, S3T, S3_L, "vic_smoke_alarm", completed=True)
S3_TOK = su("select reminder_token from public.compliance_items where location_id = %s", [S3_L])[0][0]
act(None, "select * from public.reminder_opt_out(%s)", [S3_TOK])
act(S3U, "delete from public.locations where id = %s", [S3_L])
S3_L2 = add_location(S3U, S3T, S3_C, "S3  Rental St")   # the same address, typed again with a double space
start_visit(S3U, S3T, S3_L2, "vic_smoke_alarm", completed=True)
S3_ON = su("select reminders_enabled from public.compliance_items where location_id = %s", [S3_L2])
check("S3: the check made there again comes back with the client's reminders off", S3_ON == [(False,)], str(S3_ON))
check("S3: …and the reminder job's own test says opted out",
      su("select public.reminder_opted_out(%s, %s, 'vic_smoke_alarm') is not null", [S3T, S3_L2])[0][0])

# ── Step B5: signing up, and what a signed-out caller can reach ────────────
print("\n— Step B5: every row of the starter table in 2.3 makes the right team")
B5_U = user("b5-owner@signup.test")


def b5_team(name, account_type, pack, state=None, addons=()):
    # One person, many teams of a trade: made for Pro (D11), the same function underneath.
    return one(B5_U, "select id from public.create_organisation_for_pro(%s, %s, %s, '', %s, %s)",
               [name, account_type, pack, state, list(addons)])


def b5_packs(team):
    return sorted(r[0] for r in su("select pack_id from public.team_packs where team_id = %s", [team]))


def b5_row(team):
    return su("select account_type, state, addons_wanted from public.teams where id = %s", [team])[0]


B5_AV = b5_team("AV Co", "provider", "av")
check("B5: AV integration, in any state, starts on av", b5_packs(B5_AV) == ["av"], str(b5_packs(B5_AV)))
check("B5: …with no state asked for, so none recorded", b5_row(B5_AV) == ("provider", None, []), str(b5_row(B5_AV)))
for b5_state, b5_pack in (("VIC", "vic_rental"), ("QLD", "qld_electrical"), ("NSW", "electrical_general"),
                          ("SA", "electrical_general"), ("WA", "electrical_general"), ("TAS", "electrical_general"),
                          ("ACT", "electrical_general"), ("NT", "electrical_general")):
    b5_t = b5_team(f"Sparks {b5_state}", "provider", b5_pack, b5_state)
    check(f"B5: electrical work in {b5_state} starts on {b5_pack}, with its state recorded",
          b5_packs(b5_t) == [b5_pack] and b5_row(b5_t)[1] == b5_state, f"{b5_packs(b5_t)} {b5_row(b5_t)}")
    check(f"B5: …and the rows the pack's lists save into are there ({b5_state})",
          su("""select count(*) from public.workflows w where w.pack_id = %s and not exists
                  (select 1 from public.team_templates t where t.team_id = %s and t.kind = w.id)""",
             [b5_pack, b5_t])[0][0] == 0)
for b5_kind in ("landlord", "agency"):
    b5_t = b5_team(f"A {b5_kind}", b5_kind, None)
    check(f"B5: a {b5_kind} gets no pack", b5_packs(b5_t) == [] and b5_row(b5_t)[0] == b5_kind, str(b5_packs(b5_t)))
    b5_e = one(B5_U, "select public.team_entitlements(%s)", [b5_t])
    check(f"B5: …and its entitlements say so, with no starter to swap",
          b5_e["packs"] == ["core"] and b5_e["account_type"] == b5_kind and b5_e["starter_pack"] is None and b5_e["starter_in_use"] is False,
          str(b5_e))

print("\n— Step B5: what a new team said")
B5_ADD = b5_team("Add-ons", "provider", "vic_rental", "VIC", ["av", "qld_electrical", "vic_rental", "core", "not-a-pack"])
check("B5: add-ons are noted, without the starter, core or anything made up",
      b5_row(B5_ADD)[2] == ["av", "qld_electrical"], str(b5_row(B5_ADD)))
check("B5: …and noted only: the team holds its starter and nothing else", b5_packs(B5_ADD) == ["vic_rental"], str(b5_packs(B5_ADD)))
check("B5: a landlord's add-ons aren't noted", b5_row(b5_team("Rentals", "landlord", None, None, ["av"]))[2] == [])

b5_count = lambda: su("select count(*) from public.teams")[0][0]
b5_before = b5_count()
refused("B5: a state that doesn't exist is refused", user("b5-nowhere@signup.test"),
        "select public.create_organisation('Nowhere', 'provider', 'av', '', 'XX', '{}')", sqlstate="23514")
refused("B5: an inspecting team still has to choose a pack", B5_U,
        "select public.create_organisation('No Pack', 'provider', null, '', 'VIC', '{}')", contains="Choose the pack")
refused("B5: a pack that doesn't exist is refused", B5_U,
        "select public.create_organisation('Bad Pack', 'provider', 'nope', '', 'VIC', '{}')", contains="no pack")
check("B5: …and none of those left a team behind", b5_count() == b5_before, f"{b5_before} → {b5_count()}")
refused("B5: signed out, a team can't be made this way", None,
        "select public.create_organisation('Anon', 'provider', 'av', '', null, '{}')", sqlstate="42501")
check("B5: 0006's three-argument call still means 0006's function",
      b5_packs(one(user("b5-short@signup.test"), "select id from public.create_organisation('Short', 'provider', 'av')")) == ["av"])
refused("B5: the team's state can't be changed from the app", B5_U,
        "update public.teams set state = 'VIC' where id = %s", [B5_AV], sqlstate="42501")
refused("B5: …nor its noted add-ons", B5_U,
        "update public.teams set addons_wanted = '{av}' where id = %s", [B5_AV], sqlstate="42501")

print("\n— Step B5: whether the starter can still be swapped")
b5_ent = lambda team: one(B5_U, "select public.team_entitlements(%s)", [team])
check("B5: a new team's starter is named, and unused",
      b5_ent(B5_AV)["starter_pack"] == "av" and b5_ent(B5_AV)["starter_in_use"] is False, str(b5_ent(B5_AV)))
_, B5_L = add_site(B5_U, B5_AV, "B5 Site")
start_visit(B5_U, B5_AV, B5_L, "maintenance")
check("B5: a visit under it marks it used", b5_ent(B5_AV)["starter_in_use"] is True)
b5_custom_t = b5_team("Custom Only", "provider", "av")
su("update public.subscriptions set plan = 'pro', seats = 2 where team_id = %s", [b5_custom_t])   # Custom List is Pro's (E6g)
_, B5_L2 = add_site(B5_U, b5_custom_t, "B5 Custom")
start_visit(B5_U, b5_custom_t, B5_L2, "custom")
check("B5: a Custom List visit doesn't, since it isn't under the pack", b5_ent(b5_custom_t)["starter_in_use"] is False)
act(B5_U, "select public.choose_starter_pack(%s, 'vic_rental')", [b5_custom_t])
check("B5: …so it can still be swapped, and the answer follows",
      b5_ent(b5_custom_t)["starter_pack"] == "vic_rental" and b5_packs(b5_custom_t) == ["vic_rental"], str(b5_ent(b5_custom_t)))
check("B5: the team from before the plans has no starter to swap (its AV was granted free)",
      one(O, "select public.team_entitlements(%s)", [T0])["starter_pack"] is None)

print("\n— Step B5: report records")
_, B5_RL = add_site(O, T0, "B5 Records")
B5_RV = start_visit(O, T0, B5_RL, "maintenance", completed=True)
b5_exports = lambda visit=B5_RV: su("select revision from public.visit_exports where visit_id = %s order by 1", [visit])
act(O2, "insert into public.visit_exports (team_id, visit_id, revision, filename) values (%s, %s, 1, 'one.xlsx')", [T0, B5_RV])
act(O2, "insert into public.visit_exports (team_id, visit_id, revision, filename) values (%s, %s, 2, 'two.xlsx')", [T0, B5_RV])
check("B5: a member still files reports", b5_exports() == [(1,), (2,)], str(b5_exports()))
act(O2, """insert into public.visit_exports (team_id, visit_id, revision, filename) values (%s, %s, 2, 'again.xlsx')
           on conflict (visit_id, revision) do update set filename = excluded.filename""", [T0, B5_RV])
check("B5: …and re-stamps one, which is what replacing a report does",
      su("select filename from public.visit_exports where visit_id = %s and revision = 2", [B5_RV]) == [("again.xlsx",)])
check("B5: …but deleting a record does nothing for a member",
      act(O2, "delete from public.visit_exports where visit_id = %s and revision = 1 returning revision", [B5_RV]) == []
      and b5_exports() == [(1,), (2,)], str(b5_exports()))
act(O, "delete from public.visit_exports where visit_id = %s and revision = 1", [B5_RV])
check("B5: an owner can", b5_exports() == [(2,)], str(b5_exports()))
su("update public.team_members set role = 'admin' where team_id = %s and user_id = %s", [T0, O2])
act(O2, "delete from public.visit_exports where visit_id = %s and revision = 2", [B5_RV])
check("B5: so can an admin", b5_exports() == [], str(b5_exports()))
su("update public.team_members set role = 'member' where team_id = %s and user_id = %s", [T0, O2])
act(O, "insert into public.visit_exports (team_id, visit_id, revision, filename) values (%s, %s, 1, 'one.xlsx')", [T0, B5_RV])
act(O2, "delete from public.visits where id = %s", [B5_RV])
check("B5: deleting a whole visit still takes its records with it", b5_exports() == [], str(b5_exports()))

print("\n— Step B5: what a signed-out caller can reach")
B5_PUBLIC = ["email_is_registered", "invite_preview", "reminder_opt_out", "report_preview"]
B5_CLOSED = (
    ("all_members_overview", "select public.all_members_overview()", None),
    ("create_organisation", "select public.create_organisation('Anon', 'provider', 'av')", None),
    ("is_team_admin", "select public.is_team_admin(%s)", [T0]),
    ("is_team_member", "select public.is_team_member(%s)", [T0]),
    ("is_team_owner", "select public.is_team_owner(%s)", [T0]),
    ("move_member", "select public.move_member(%s, %s, %s)", [O2, T0, T0]),
    ("my_teams", "select public.my_teams()", None),
    ("set_member_role", "select public.set_member_role(%s, %s, 'member')", [T0, O2]),
    ("team_members_list", "select public.team_members_list(%s)", [T0]),
    ("transfer_ownership", "select public.transfer_ownership(%s, %s)", [T0, O2]),
)


def b5_anon_can_call():
    return [r[0] for r in su("""select p.proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace
                                 where n.nspname = 'public' and has_function_privilege('anon', p.oid, 'execute')
                                   and not exists (select 1 from pg_depend d where d.objid = p.oid and d.deptype = 'e')
                                 order by 1""")]


for b5_name, b5_sql, b5_args in B5_CLOSED:
    refused(f"B5: signed out, {b5_name} is refused before it runs", None, b5_sql, b5_args,
            contains="permission denied", sqlstate="42501")
    check(f"B5: …while a signed-in caller can still run {b5_name}",
          su("select has_function_privilege('authenticated', p.oid, 'execute') from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname = %s", [b5_name])[0][0])
check("B5: only the four public functions are left callable signed out", b5_anon_can_call() == B5_PUBLIC, str(b5_anon_can_call()))
check("B5: signed out, the sign-in page's check still answers",
      one(None, "select public.email_is_registered('owner@legacy.test')") is True)
check("B5: …the invitation page's", act(None, "select public.invite_preview(%s)", [uuid.uuid4()]) is not None)
check("B5: …the report link's", act(None, "select public.report_preview(%s)", [uuid.uuid4()]) is not None)
check("B5: …and the opt-out link's", act(None, "select public.reminder_opt_out(%s)", [uuid.uuid4()]) is not None)
refused("B5: nobody signed in can run the confirmation trigger's function directly", O,
        "select public.consume_invite_on_confirm()", sqlstate="42501")
for b5_fn in ("consume_invite_on_confirm", "set_updated_at"):
    check(f"B5: {b5_fn} is closed to signed-in callers too",
          not su("select has_function_privilege('authenticated', 'public.' || %s || '()', 'execute')", [b5_fn])[0][0])
check("B5: no policy needs anon to run a closed function: they are all for signed-in callers",
      su("""select count(*) from pg_policies where schemaname in ('public', 'storage')
             and policyname not like 'stub%%' and roles <> '{authenticated}'""")[0][0] == 0,
      str(su("""select schemaname, tablename, policyname, roles::text from pg_policies
                 where schemaname in ('public', 'storage') and roles <> '{authenticated}'""")))

# The confirmation trigger, fired by a role that can't run its function: what Supabase's own
# auth service does. If closing it stopped invitations working, this is where it would show.
su("""do $$ begin
        if not exists (select 1 from pg_roles where rolname = 'b5_auth_service') then
          create role b5_auth_service nologin;
        end if;
      end $$""")
su("grant usage on schema auth to b5_auth_service")
su("grant select, insert, update on auth.users to b5_auth_service")
B5_IO = user("b5-inviter@signup.test")
B5_IT = one(B5_IO, "select id from public.create_organisation('Invited Into', 'provider', 'av')")
su("update public.subscriptions set plan = 'pro', seats = 5 where team_id = %s", [B5_IT])
B5_TOK = one(B5_IO, "select token from public.create_invite(%s, 'b5-invitee@signup.test')", [B5_IT])
B5_NEW = uuid.uuid4()
check("B5: that role really can't run it",
      not su("select has_function_privilege('b5_auth_service', 'public.consume_invite_on_confirm()', 'execute')")[0][0])
with db.transaction():
    db.execute("set local role b5_auth_service")
    db.execute("insert into auth.users (id, email, raw_user_meta_data, email_confirmed_at) values (%s, %s, %s, now())",
               [B5_NEW, "b5-invitee@signup.test", json.dumps({"invite_token": str(B5_TOK)})])
check("B5: confirming an email still takes up its invitation",
      su("select role from public.team_members where team_id = %s and user_id = %s", [B5_IT, B5_NEW]) == [("member",)],
      str(su("select role from public.team_members where user_id = %s", [B5_NEW])))
B5_TC, _ = add_site(B5_IO, B5_IT, "B5 Touched")
b5_touched = lambda: su("select updated_at from public.clients where id = %s", [B5_TC])
b5_was = b5_touched()
act(B5_IO, "update public.clients set name = 'B5 Touched Again' where id = %s", [B5_TC])
check("B5: the updated-at trigger still fires for a signed-in writer", b5_touched() != b5_was, f"{b5_was} → {b5_touched()}")

# R6 — a completed visit with no first completion on record still keeps its date when it is reopened.
print("\n— Re-check R6: a visit completed without the triggers still keeps its first completion date")
R6U = user("r6-owner@recheck.test")
R6T = one(R6U, "select id from public.create_organisation('R6 Sparks', 'provider', 'vic_rental')")
su("update public.subscriptions set plan = 'pro' where team_id = %s", [R6T])
_, R6_L = add_site(R6U, R6T, "R6 Rental")
R6_V = start_visit(R6U, R6T, R6_L, "vic_smoke_alarm")
# Completed the way a write with the triggers off leaves it: a restore, or an app write that lands between
# 0006's backfill and the triggers it creates further down.
su_raw("""update public.visits set started_at = now() - interval '370 days', completed_at = now() - interval '365 days',
                 first_completed_at = null where id = %s""", [R6_V])
for _f in ("0006_editions.sql", "0007_compliance_and_reports.sql"):
    run_file(NEW / _f)   # a re-run, which 0006's backfill is there to cover
check("R6: re-running 0006 fills in when such a visit was first completed",
      su("select first_completed_at is not distinct from completed_at from public.visits where id = %s", [R6_V])[0][0])
su_raw("update public.visits set first_completed_at = null where id = %s", [R6_V])   # and if it still has none…
act(R6U, "update public.visits set completed_at = null where id = %s", [R6_V])
act(R6U, "update public.visits set completed_at = now() where id = %s", [R6_V])
check("R6: …reopening it and completing it again still keeps last year's date",
      su("select completed_at < now() - interval '300 days' from public.visits where id = %s", [R6_V])[0][0],
      str(su("select completed_at from public.visits where id = %s", [R6_V])[0][0]))

# R7 — re-running 0006 on its own, after 0007, keeps 0007's pack_in_use().
print("\n— Re-check R7: re-running 0006 on its own keeps sent reports counting as work under the pack")
run_file(NEW / "0006_editions.sql")   # 0006 alone, after 0007: a fix to 0006 re-run by itself
R7U = user("r7-owner@recheck.test")
R7T = one(R7U, "select id from public.create_organisation('R7 Sparks', 'provider', 'vic_rental')")
_, R7_L = add_site(R7U, R7T, "R7 Rental")
R7_V = start_visit(R7U, R7T, R7_L, "vic_smoke_alarm", completed=True)
act(R7U, "select public.send_report(%s, 'owner@r7.test')", [R7_V])
act(R7U, "delete from public.visits where id = %s", [R7_V])
refused("R7: with 0006 re-run by itself, a sent report still keeps the starter pack fixed", R7U,
        "select public.choose_starter_pack(%s, 'qld_electrical')", [R7T], contains="cannot be swapped",
        sqlstate="PT402")
run_file(NEW / "0007_compliance_and_reports.sql")   # leave the database as both files make it
run_file(NEW / "0022_room_photos.sql")   # and its later version of 0007's attachment gate and policy

# B5 again: 0006 and 0007 have just been re-run, by themselves and without 0008.
print("\n— Step B5: re-running 0006 and 0007 by themselves doesn't undo 0008")
check("B5: only the four public functions are still callable signed out", b5_anon_can_call() == B5_PUBLIC, str(b5_anon_can_call()))
B5_AFTER = one(user("b5-after@signup.test"), "select id from public.create_organisation('After Re-run', 'provider', 'vic_rental', '', 'VIC', '{}')")
check("B5: the sign-up call still means the one function", b5_row(B5_AFTER)[1] == "VIC", str(b5_row(B5_AFTER)))
check("B5: …and the short call the other",
      b5_packs(one(user("b5-after-short@signup.test"), "select id from public.create_organisation('After Short', 'provider', 'av')")) == ["av"])
_, B5_AL = add_site(O, T0, "B5 After")
B5_AV2 = start_visit(O, T0, B5_AL, "maintenance", completed=True)
act(O, "insert into public.visit_exports (team_id, visit_id, revision, filename) values (%s, %s, 1, 'one.xlsx')", [T0, B5_AV2])
check("B5: a member still can't delete a report record, though 0007 put its policy back",
      act(O2, "delete from public.visit_exports where visit_id = %s returning revision", [B5_AV2]) == []
      and su("select count(*) from public.visit_exports where visit_id = %s", [B5_AV2])[0][0] == 1)
run_file(NEW / "0008_signup.sql")   # leave the database as all three files make it
check("B5: re-running 0008 afterwards puts back what 0006 replaced",
      "starter_pack" in one(O, "select public.team_entitlements(%s)", [T0]))

# ── Step C4: which checks a team's clients said are no longer needed (0009) ──
print("\n— Step C4: the Due page's opt-outs, from the opt-out list, for the team's own members")
C4_OPTED = act(S3U, "select location_id, obligation, opted_out_at is not null from public.due_opt_outs(%s)", [S3T])
check("C4: a member sees which of the team's checks a client opted out of",
      C4_OPTED == [(S3_L2, "vic_smoke_alarm", True)], str(C4_OPTED))
check("C4: …a team with none has none",
      act(PO, "select * from public.due_opt_outs(%s)", [TPM]) == [])
check("C4: …and nobody outside the team learns anything",
      act(X, "select * from public.due_opt_outs(%s)", [S3T]) == []
      and act(PO, "select * from public.due_opt_outs(%s)", [S3T]) == [])
refused("C4: anonymous callers cannot ask", None, "select * from public.due_opt_outs(%s)", [S3T], sqlstate="42501")
refused("C4: the rule it answers with stays closed to members", S3U,
        "select public.reminder_opted_out(%s, %s, 'vic_smoke_alarm')", [S3T, S3_L2], sqlstate="42501")

# The case the plan warns about: the check made again while the contact's email
# was blank comes back "on", and the opt-out list still says no.
act(S3U, "update public.clients set contact_email = '' where id = %s", [S3_C])
act(S3U, "delete from public.compliance_items where location_id = %s", [S3_L2])
start_visit(S3U, S3T, S3_L2, "vic_smoke_alarm", completed=True)
act(S3U, "update public.clients set contact_email = 'sky@s3-landlord.test' where id = %s", [S3_C])
C4_ON = su("select reminders_enabled from public.compliance_items where location_id = %s", [S3_L2])
check("C4: a check made again with the email blank reads \"on\" itself…", C4_ON == [(True,)], str(C4_ON))
check("C4: …but the Due page is still told the client opted out",
      [r[1] for r in act(S3U, "select location_id, obligation from public.due_opt_outs(%s)", [S3T])] == ["vic_smoke_alarm"])

run_file(NEW / "0009_due_opt_outs.sql")   # re-run last, after every other file's re-runs
check("C4: 0009 re-runs after the rest and still answers",
      len(act(S3U, "select * from public.due_opt_outs(%s)", [S3T])) == 1)

# ── Step C5: the devices signed in to your account (0010) ───────────────────
print("\n— Step C5: your own logins, listed and ended by you alone")
C5_A = user("c5-a@devices.test")
C5_B = user("c5-b@devices.test")
C5_A1, C5_A2, C5_OLD, C5_B1 = uuid.uuid4(), uuid.uuid4(), uuid.uuid4(), uuid.uuid4()
for sid, uid, agent, refreshed, not_after in (
    (C5_A1, C5_A, "Mozilla/5.0 (iPhone) Safari", "2026-11-04 01:00:00", None),
    (C5_A2, C5_A, "Mozilla/5.0 (Windows NT 10.0) Edg/130", "2026-11-03 22:00:00", None),
    (C5_OLD, C5_A, "Old phone", "2026-01-01 00:00:00", "2026-02-01 00:00:00+00"),
    (C5_B1, C5_B, "Someone else's", "2026-11-04 02:00:00", None),
):
    su("""insert into auth.sessions (id, user_id, created_at, updated_at, not_after, refreshed_at, user_agent, ip)
          values (%s, %s, now() - interval '2 days', now() - interval '2 days', %s, %s, %s, '203.0.113.7')""",
       [sid, uid, not_after, refreshed, agent])
    su("insert into auth.refresh_tokens (token, user_id, revoked, session_id) values (%s, %s, false, %s)",
       [f"tok-{sid}", str(uid), sid])

C5_MINE = act(C5_A, "select * from public.my_devices()")
check("C5: a person sees their own logins, newest use first, and not one that has run out",
      [r[0] for r in C5_MINE] == [C5_A1, C5_A2], str([(r[0], r[1]) for r in C5_MINE]))
check("C5: …each with its browser details and times, and nothing else: no token, no IP address",
      len(C5_MINE[0]) == 4 and C5_MINE[0][1] == "Mozilla/5.0 (iPhone) Safari" and "203.0.113.7" not in str(C5_MINE))
check("C5: …last used as the Auth server recorded it, in UTC",
      C5_MINE[0][3] == datetime(2026, 11, 4, 1, 0, tzinfo=timezone.utc), str(C5_MINE[0][3]))
check("C5: …and nobody else's", not any(r[0] == C5_B1 for r in C5_MINE)
      and [r[0] for r in act(C5_B, "select * from public.my_devices()")] == [C5_B1])

refused("C5: someone else's login can't be ended", C5_B, "select public.end_device(%s)", [C5_A1],
        contains="isn't one of yours", sqlstate="P0002")
check("C5: …and is still there", su("select count(*) from auth.sessions where id = %s", [C5_A1])[0][0] == 1)
act(C5_A, "select public.end_device(%s)", [C5_A2])
check("C5: ending one of your own deletes it, and its refresh tokens with it, so it can't renew",
      su("select count(*) from auth.sessions where id = %s", [C5_A2])[0][0] == 0
      and su("select count(*) from auth.refresh_tokens where session_id = %s", [C5_A2])[0][0] == 0)
check("C5: …while your other login keeps its own",
      su("select count(*) from auth.refresh_tokens where session_id = %s", [C5_A1])[0][0] == 1)
refused("C5: one already ended reads the same as someone else's", C5_A, "select public.end_device(%s)", [C5_A2],
        sqlstate="P0002")
refused("C5: signed out, nobody can list logins", None, "select * from public.my_devices()", sqlstate="42501")
refused("C5: …or end one", None, "select public.end_device(%s)", [C5_A1], sqlstate="42501")
refused("C5: the logins themselves stay closed to signed-in users", C5_A, "select * from auth.sessions", sqlstate="42501")

run_file(NEW / "0010_signed_in_devices.sql")   # re-run last, after every other file's re-runs
check("C5: 0010 re-runs after the rest and still answers",
      [r[0] for r in act(C5_A, "select * from public.my_devices()")] == [C5_A1])

# ── Step D2: sending reports, capped, and nothing unfinished (0011) ────────────
print("\n— Step D2: a daily cap on sending reports, and no [timeframe] left in one")
# 0007 was re-run by itself above (R6, R7, B5), which puts back its send_report()
# without the cap: re-running 0011 after it is how it's applied, and what's tested.
run_file(NEW / "0011_report_sending.sql")
D2U = user("d2-owner@sending.test")
D2T = one(D2U, "select id from public.create_organisation('D2 Sparks', 'provider', 'vic_rental')")
_, D2_L = add_site(D2U, D2T, "D2 Rental")
D2_V = start_visit(D2U, D2T, D2_L, "vic_smoke_alarm", completed=True)
D2_SENT = lambda team: su("select count(*) from public.report_deliveries where provider_team_id = %s", [team])[0][0]


def d2_try(uid, sql, params):
    """A send that, refused, fails its check instead of stopping the suite."""
    try:
        return one(uid, sql, params)
    except psycopg.Error as e:
        print(f"      refused: {e.sqlstate}: {str(e).splitlines()[0]}")
        return None


waiting = json.dumps({"site": {"failed": [{"label": "Works", "note": "Replace within [timeframe]", "unfinished": True}]}, "rooms": []})
in_room = json.dumps({"site": None, "rooms": [{"name": "Bedroom", "failed": [{"label": "x", "note": "[timeframe]", "unfinished": True}]}]})
refused("D2: a report with a note still saying [timeframe] isn't sent", D2U,
        "select public.send_report(%s, 'owner@d2-landlord.test', %s::jsonb)", [D2_V, waiting], sqlstate="23514", contains="[timeframe]")
refused("D2: …nor one with it in a room", D2U,
        "select public.send_report(%s, 'owner@d2-landlord.test', %s::jsonb)", [D2_V, in_room], sqlstate="23514")
check("D2: …and nothing was sent or counted", D2_SENT(D2T) == 0
      and su("select count(*) from public.report_sends where team_id = %s", [D2T])[0][0] == 0)
done_note = json.dumps({"site": {"failed": [{"label": "Works", "note": "Replace within 7 days"}]}, "rooms": []})
D2_FIRST = d2_try(D2U, "select id from public.send_report(%s, 'owner@d2-landlord.test', %s::jsonb)", [D2_V, done_note])
check("D2: one whose notes are finished goes", D2_FIRST is not None)

for _ in range(9):
    d2_try(D2U, "select id from public.send_report(%s, 'owner@d2-landlord.test')", [D2_V])
check("D2: a Free team sends 10 in a day", D2_SENT(D2T) == 10, str(D2_SENT(D2T)))
refused("D2: …and the 11th is refused with the cap's code", D2U,
        "select public.send_report(%s, 'owner@d2-landlord.test')", [D2_V], sqlstate="PT429", contains="10 reports")
check("D2: …which sends nothing", D2_SENT(D2T) == 10)
refused("D2: \"Send again\" counts too, since it emails", D2U, "select public.resend_report(%s)", [D2_FIRST], sqlstate="PT429")

D2U2 = user("d2-other@sending.test")
D2T2 = one(D2U2, "select id from public.create_organisation('D2 Other', 'provider', 'vic_rental')")
_, D2_L2 = add_site(D2U2, D2T2, "D2 Other Rental")
D2_V2 = start_visit(D2U2, D2T2, D2_L2, "vic_smoke_alarm", completed=True)
check("D2: another team's sends are its own", d2_try(D2U2, "select id from public.send_report(%s, 'a@b.test')", [D2_V2]) is not None)

su("update public.report_sends set sent_at = now() - interval '25 hours' where team_id = %s", [D2T])
check("D2: a send more than 24 hours ago no longer counts",
      d2_try(D2U, "select id from public.send_report(%s, 'owner@d2-landlord.test')", [D2_V]) is not None)
check("D2: …and \"Send again\" goes, with a new token",
      d2_try(D2U, "select token from public.resend_report(%s)", [D2_FIRST]) is not None
      and su("select count(*) from public.report_sends where team_id = %s and sent_at > now() - interval '1 hour'", [D2T])[0][0] == 2)

su("update public.subscriptions set plan = 'pro', status = 'active' where team_id = %s", [D2T])
for _ in range(48):
    if d2_try(D2U, "select id from public.send_report(%s, 'owner@d2-landlord.test')", [D2_V]) is None:
        break
check("D2: a Pro team sends 50 in a day", su("select count(*) from public.report_sends where team_id = %s and sent_at > now() - interval '24 hours'", [D2T])[0][0] == 50)
refused("D2: …and the 51st is refused", D2U, "select public.send_report(%s, 'owner@d2-landlord.test')", [D2_V], sqlstate="PT429", contains="50 reports")

refused("D2: the send log is closed to members", D2U, "select * from public.report_sends", sqlstate="42501")
refused("D2: …and so is counting a send by hand", D2U, "select public._count_report_send(%s, null)", [D2T], sqlstate="42501")
refused("D2: …or reading a team's cap", D2U, "select public.report_send_cap(%s)", [D2T], sqlstate="42501")
D2_LOGGED = lambda: su("select count(*) from public.report_sends where team_id = %s", [D2T])[0][0]
before = D2_LOGGED()
d2_try(D2U, "select public.revoke_report(%s)", [D2_FIRST])
check("D2: withdrawing a report doesn't take its send back",
      su("select count(*) from public.report_deliveries where id = %s", [D2_FIRST])[0][0] == 0
      and D2_LOGGED() == before == 60, f"{before} -> {D2_LOGGED()}")

run_file(NEW / "0011_report_sending.sql")   # re-run last, after every other file's re-runs
refused("D2: 0011 re-runs and the cap still holds", D2U, "select public.send_report(%s, 'owner@d2-landlord.test')", [D2_V], sqlstate="PT429")

# ── Step D3b: report-file reads five columns and nothing else (0012) ─────────
print("\n— Step D3b: what the report-file function may read with the service-role key")
# The stub grants service_role everything by default, as some projects do; the
# live one granted it nothing. 0012 ends up the same on both.
run_file(NEW / "0012_report_file_access.sql")


def as_service(sql, params=None):
    with db.transaction():
        db.execute("set local role service_role")
        cur = db.execute(sql, params)
        return cur.fetchall() if cur.description else None


def service_refused(name, sql, params=None):
    try:
        as_service(sql, params)
    except psycopg.Error as e:
        check(name, e.sqlstate == "42501", f"{e.sqlstate}: {str(e).splitlines()[0]}")
        return
    check(name, False, "it was allowed")


D3_TOKEN, D3_PATH = su("select token, file_path from public.report_deliveries where file_path is not null limit 1")[0]
try:
    row = as_service("select file_path, link_expires_at, claimed_at, recipient_team_id from public.report_deliveries where token = %s", [D3_TOKEN])
except psycopg.Error as e:
    row = []
    print(f"      refused: {e.sqlstate}: {str(e).splitlines()[0]}")
check("D3b: the function's lookup works: one row, by token, the four columns it decides by", len(row) == 1 and row[0][0] == D3_PATH)
service_refused("D3b: …but not the recipient's address", "select recipient_email from public.report_deliveries where token = %s", [D3_TOKEN])
service_refused("D3b: …nor the report itself", "select snapshot from public.report_deliveries where token = %s", [D3_TOKEN])
service_refused("D3b: …nor every column at once", "select * from public.report_deliveries limit 1")
service_refused("D3b: …and it changes nothing", "update public.report_deliveries set claimed_at = now() where token = %s", [D3_TOKEN])
run_file(NEW / "0012_report_file_access.sql")
try:
    again = as_service("select file_path from public.report_deliveries where token = %s", [D3_TOKEN])
except psycopg.Error:
    again = []
check("D3b: 0012 re-runs, and the lookup still works", len(again) == 1)

# ── Step D4a: landlords read their reports without the sender's ids (0013) ────
print("\n— Step D4a: what the account a report was saved to reads, and what it doesn't")
# 0007 was re-run by itself above, which puts back its policies: re-running 0013
# after it is how it's applied.
run_file(NEW / "0013_received_reports.sql")
check("D4a: the landlord no longer reads the delivery row itself", one(J, "select count(*) from public.report_deliveries") == 0)
check("D4a: …the team that sent it still does", one(A, "select count(*) from public.report_deliveries where id = %s", [D1]) == 1)
mine = act(J, "select id, workflow, completed_on, recipient_email, file_path, recipient_location_id, snapshot from public.received_reports() where id = %s", [D1])
check("D4a: received_reports() gives the landlord their report, filed where it is",
      len(mine) == 1 and mine[0][1] == "Electrical safety check" and mine[0][3] == "jane@landlord.test" and mine[0][5] == JL, str(mine[0][:6]) if mine else "none")
returned = su("select pg_get_function_result('public.received_reports()'::regprocedure)")[0][0]
check("D4a: …and none of the sender's ids", not any(c in returned for c in ("provider_team_id", "provider_location_id", "visit_id", "sent_by", "claimed_by")), returned)
snap = mine[0][6] if mine else {}
check("D4a: …nor the sender's team or who signed it off, inside the report",
      "team_id" not in (snap.get("provider") or {}) and "signed_by" not in (snap.get("signoff") or {}) and (snap.get("provider") or {}).get("name"))
check("D4a: the team that sent it isn't given it that way", one(A, "select count(*) from public.received_reports()") == 0)
check("D4a: …nor is anyone else", one(X, "select count(*) from public.received_reports()") == 0)
refused("D4a: signed out, nothing", None, "select * from public.received_reports()", sqlstate="42501")
check("D4a: the landlord still reads the report's PDF",
      one(J, "select count(*) from storage.objects where bucket_id = 'reports' and name = %s", [f"{TA}/r1.pdf"]) == 1)
check("D4a: …and the sender theirs; an outsider neither",
      one(A, "select count(*) from storage.objects where bucket_id = 'reports' and name = %s", [f"{TA}/r1.pdf"]) == 1
      and one(X, "select count(*) from storage.objects where bucket_id = 'reports' and name = %s", [f"{TA}/r1.pdf"]) == 0)
check("D4a: the PDF check answers only for the asker's own reports",
      one(J, "select public.can_read_received_report(%s)", [f"{TA}/r1.pdf"]) is True
      and one(X, "select public.can_read_received_report(%s)", [f"{TA}/r1.pdf"]) is False)

check("D4a: the landlord sees whether a report's site files itself", one(J, "select files_itself from public.received_reports() where id = %s", [D1]) is True)
refused("D4a: …can't delete the link directly any more", J, "delete from public.site_links", sqlstate="42501")
refused("D4a: an outsider can't stop it filing", X, "select public.stop_auto_filing(%s)", [D1], contains="not in your account")
refused("D4a: …nor can the team that sent it, this way", A, "select public.stop_auto_filing(%s)", [D1], contains="not in your account")
D4_LINKS = su("select count(*) from public.site_links where recipient_team_id = %s", [TJ])[0][0]
act(J, "select public.stop_auto_filing(%s)", [D1])
check("D4a: the landlord stops it filing itself", one(J, "select files_itself from public.received_reports() where id = %s", [D1]) is False
      and su("""select count(*) from public.site_links l join public.report_deliveries d
                  on d.provider_location_id = l.provider_location_id and d.recipient_team_id = l.recipient_team_id
                 where d.id = %s""", [D1])[0][0] == 0
      and su("select count(*) from public.site_links where recipient_team_id = %s", [TJ])[0][0] == D4_LINKS - 1, f"{D4_LINKS} links before")
check("D4a: …and the report stays filed where it was", one(J, "select recipient_location_id from public.received_reports() where id = %s", [D1]) == JL)
V4A = uuid.uuid4()
act(A, "insert into public.visits (id, team_id, location_id, kind) values (%s, %s, %s, 'vic_electrical_safety')", [V4A, TA, LOCS[0]])
act(A, "update public.visits set completed_at = now(), outcome = 'compliant' where id = %s", [V4A])
nxt = act(A, "select recipient_team_id, recipient_location_id from public.send_report(%s, 'jane@landlord.test')", [V4A])[0]
check("D4a: the next report for that site waits to be saved, instead of filing itself", nxt[0] is None and nxt[1] is None, str(nxt))

run_file(NEW / "0013_received_reports.sql")   # re-run last, after every other file's re-runs
check("D4a: 0013 re-runs, and the landlord still reads only through it",
      one(J, "select count(*) from public.report_deliveries") == 0 and one(J, "select count(*) from public.received_reports() where id = %s", [D1]) == 1)

# ── Step D4d: a landlord's own checks, and their certificates (0014) ─────────
print("\n— Step D4d: checks a landlord enters by hand, and certificates for them")
run_file(NEW / "0014_certificates.sql")
OWN = one(J, """insert into public.compliance_items (team_id, location_id, obligation, label, interval_months, last_done_on)
               values (%s, %s, 'own:gas-check', 'Gas check', 24, '2025-03-15') returning id""", [TJ, JL])
row = act(J, "select next_due_on, active from public.compliance_items where id = %s", [OWN])[0]
check("D4d: a check entered by hand works out its next due date", str(row[0]) == "2027-03-15" and row[1] is True, str(row))
act(J, "update public.compliance_items set last_done_on = '2026-11-01' where id = %s", [OWN])
check("D4d: …and moves it on when it's done again",
      str(one(J, "select next_due_on from public.compliance_items where id = %s", [OWN])) == "2028-11-01")
refused("D4d: the same check twice at one property is refused", J,
        "insert into public.compliance_items (team_id, location_id, obligation, label, interval_months, last_done_on) values (%s, %s, 'own:gas-check', 'Gas check', 12, '2026-01-01')",
        [TJ, JL], sqlstate="23505")
refused("D4d: nobody else can add one to the landlord's property", X,
        "insert into public.compliance_items (team_id, location_id, obligation, label, interval_months) values (%s, %s, 'own:x', 'X', 12)",
        [TJ, JL], sqlstate="42501")
CERT = f"{TJ}/checks/{OWN}/{uuid.uuid4()}.pdf"
# Limits are on in this run (see 184): a certificate is Pro's (decision D6).
refused("D4d: on Free, with limits on, a certificate can't be kept", J,
        "insert into storage.objects (bucket_id, name) values ('evidence', %s)", [CERT], sqlstate="42501")
su("update public.subscriptions set plan = 'pro', status = 'active' where team_id = %s", [TJ])
act(J, "insert into storage.objects (bucket_id, name) values ('evidence', %s)", [CERT])
act(J, "update public.compliance_items set evidence_path = %s where id = %s", [CERT, OWN])
check("D4d: a certificate goes in the landlord's own folder, and the check names it",
      one(J, "select evidence_path from public.compliance_items where id = %s", [OWN]) == CERT
      and one(J, "select count(*) from storage.objects where bucket_id = 'evidence' and name = %s", [CERT]) == 1)
refused("D4d: …never a file in another team's folder", J,
        "update public.compliance_items set evidence_path = %s where id = %s", [f"{TA}/checks/x.pdf", OWN], sqlstate="42501")
check("D4d: …and nobody else can read it", one(X, "select count(*) from storage.objects where bucket_id = 'evidence' and name = %s", [CERT]) == 0)
refused("D4d: …or put one there", X, "insert into storage.objects (bucket_id, name) values ('evidence', %s)", [f"{TJ}/checks/{OWN}/sneaky.pdf"], sqlstate="42501")
act(J, "delete from public.compliance_items where id = %s", [OWN])
check("D4d: the landlord can remove a check they entered", su("select count(*) from public.compliance_items where id = %s", [OWN])[0][0] == 0)
run_file(NEW / "0014_certificates.sql")
check("D4d: 0014 re-runs", True)

# ── Step E1a: Stripe reaches the database through apply_billing() alone (0015) ──
print("\n— Step E1a: the Stripe webhook's one function: each event once, never backwards")
# Before the next line takes everything away: 0015 itself closes its table to the key.
service_refused("E1a: the events applied are closed to the service-role key: only the function reads and writes them",
                "select * from public.stripe_events")
check("E1a: …and RLS is on, with no policy, as the second lock",
      su("""select c.relrowsecurity and not exists (select 1 from pg_policy p where p.polrelid = c.oid)
              from pg_class c where c.oid = 'public.stripe_events'::regclass""")[0][0])
# The live project gives service_role nothing on public's tables (D3b). The stub
# gives it everything, so take that away: apply_billing() has to work without it.
su("revoke all on all tables in schema public from service_role")
service_refused("E1a: as on the live project, the service-role key can't write a plan itself",
                "update public.subscriptions set plan = 'pro'")

E1_T0 = su("select date_trunc('second', now()) - interval '1 hour'")[0][0]
E1_PERIOD = E1_T0 + timedelta(days=30)
E1_CALL = """select public.apply_billing(
               p_event_id => %s, p_event_type => %s, p_event_created => %s::timestamptz,
               p_team_id => %s::uuid, p_customer_id => %s, p_subscription_id => %s, p_status => %s,
               p_seats => %s::int, p_current_period_end => %s::timestamptz, p_cancel_at => %s::timestamptz,
               p_past_due_since => %s::timestamptz, p_addon_packs => %s::text[])"""
e1_n = 0


def e1_at(seconds):
    return E1_T0 + timedelta(seconds=seconds)


def e1_args(team, at, sub="sub_A", status="active", seats=3, addons=(), event=None,
            kind="customer.subscription.updated", cancel_at=None, past_due_since=None, customer="cus_A"):
    """What the webhook sends for one event, as E1_CALL's parameters."""
    global e1_n
    if event is None:
        e1_n += 1
        event = f"evt_e1_{e1_n}"
    return [event, kind, e1_at(at), team, customer, sub, status, seats,
            E1_PERIOD, cancel_at, past_due_since, list(addons)]


def e1_bill(team, at, **kw):
    """One event, sent with the service-role key. Returns (event id, result)."""
    args = e1_args(team, at, **kw)
    return args[0], as_service(E1_CALL, args)[0][0]


def e1_plan(team):
    return su("""select plan, status, seats, current_period_end, cancel_at, past_due_since,
                        stripe_customer_id, stripe_subscription_id, updated_at
                   from public.subscriptions where team_id = %s""", [team])[0]


def e1_packs(team):
    return su("select pack_id, source from public.team_packs where team_id = %s order by pack_id", [team])


def e1_notices(team):
    return [r[0] for r in su("""select payload from public.team_notices
                                 where team_id = %s and kind = 'packs_removed' order by created_at""", [team])]


def e1_outcome(event):
    rows = su("select outcome from public.stripe_events where id = %s", [event])
    return rows[0][0] if rows else None


E1_EVENTS = lambda: su("select count(*) from public.stripe_events")[0][0]

E1_U = user("e1-owner@billing.test")
E1_T = one(E1_U, "select id from public.create_organisation('Billing Sparks', 'provider', 'vic_rental')")
E1_ONE = "select public.apply_billing('evt_x', 'checkout.session.completed', now(), %s, 'cus_x', 'sub_x', 'active', 9)"
refused("E1a: a signed-in owner can't call it for their own team", E1_U, E1_ONE, [E1_T], sqlstate="42501")
refused("E1a: …nor can anyone signed out", None, E1_ONE, [E1_T], sqlstate="42501")
refused("E1a: the events applied are closed to members", E1_U, "select * from public.stripe_events", sqlstate="42501")
refused("E1a: …and to anyone signed out", None, "select * from public.stripe_events", sqlstate="42501")
check("E1a: a new team starts on Free", e1_plan(E1_T)[:2] == ("free", "active"))

# The first event, then the same one again.
E1_FIRST, r = e1_bill(E1_T, 0, kind="checkout.session.completed", seats=3, addons=["qld_electrical"])
row = e1_plan(E1_T)
check("E1a: the first event applies: Pro, 3 seats, the period end and the Stripe ids",
      r["outcome"] == "applied" and r["is_pro"] is True and row[:4] == ("pro", "active", 3, E1_PERIOD)
      and row[6:8] == ("cus_A", "sub_A") and e1_outcome(E1_FIRST) == "applied", f"{r} {row[:8]}")
check("E1a: …and the add-on it pays for, beside the starter",
      e1_packs(E1_T) == [("qld_electrical", "addon"), ("vic_rental", "starter")] and r["packs_added"] == ["qld_electrical"],
      str(e1_packs(E1_T)))
kinds = {k for (k,) in su("select kind from public.team_templates where team_id = %s", [E1_T])}
check("E1a: …with the rows the add-on's lists save into", {"qld_smoke_alarm", "qld_electrical_safety"} <= kinds, str(sorted(kinds)))
ent = one(E1_U, "select public.team_entitlements(%s)", [E1_T])
check("E1a: …and the app sees Pro with the add-on", ent["is_pro"] and ent["seat_limit"] == 3 and "qld_electrical" in ent["packs"], json.dumps(ent))
_, E1_LOC1 = add_site(E1_U, E1_T, "Billing One")
_, E1_LOC2 = add_site(E1_U, E1_T, "Billing Two")
start_visit(E1_U, E1_T, E1_LOC1, "qld_smoke_alarm")
check("E1a: …so a visit under it starts (limits are on in this run)", True)

before, n = e1_plan(E1_T), E1_EVENTS()
_, r = e1_bill(E1_T, 0, event=E1_FIRST, seats=9, addons=[])
check("E1a: the same event again changes nothing, even sent with other values",
      r["outcome"] == "duplicate" and e1_plan(E1_T) == before and E1_EVENTS() == n
      and e1_packs(E1_T) == [("qld_electrical", "addon"), ("vic_rental", "starter")], f"{r} {e1_plan(E1_T)[:3]}")

# Out of order.
e1_bill(E1_T, 20, seats=5, addons=["qld_electrical"])
check("E1a: a newer event applies (5 seats)", e1_plan(E1_T)[2] == 5)
before = e1_plan(E1_T)
E1_OLD, r = e1_bill(E1_T, 10, status="canceled", seats=None, addons=[])
check("E1a: an older event after a newer one is ignored, and kept as older",
      r["outcome"] == "older" and e1_plan(E1_T) == before and e1_outcome(E1_OLD) == "older"
      and ("qld_electrical", "addon") in e1_packs(E1_T), f"{r} {e1_plan(E1_T)[:3]}")
_, r = e1_bill(E1_T, 20, seats=6, addons=["qld_electrical"])
check("E1a: one made in the same second as the last one applied still applies",
      r["outcome"] == "applied" and e1_plan(E1_T)[2] == 6, str(r))

# A declined card, Stripe retrying, then paid.
_, r = e1_bill(E1_T, 30, kind="invoice.payment_failed", status="past_due", seats=6,
               past_due_since=e1_at(29), addons=["qld_electrical"])
row = e1_plan(E1_T)
check("E1a: a declined card sets past due from the failed invoice, still Pro inside the 7 days",
      row[1] == "past_due" and row[5] == e1_at(29) and r["is_pro"] is True, f"{row[:6]} {r}")
check("E1a: …and the app sees the deadline",
      one(E1_U, "select public.team_entitlements(%s)", [E1_T])["past_due_until"] is not None)
e1_bill(E1_T, 40, status="past_due", seats=6, addons=["qld_electrical"])
check("E1a: a later event while still past due doesn't restart the 7 days", e1_plan(E1_T)[5] == e1_at(29), str(e1_plan(E1_T)[5]))
e1_bill(E1_T, 50, kind="invoice.paid", status="active", seats=6, addons=["qld_electrical"])
row = e1_plan(E1_T)
check("E1a: paid clears it", row[1] == "active" and row[5] is None, str(row[:6]))
e1_bill(E1_T, 60, kind="invoice.payment_failed", status="past_due", seats=6, addons=["qld_electrical"])
check("E1a: declined again with no invoice time: the 7 days run from the event's own time",
      e1_plan(E1_T)[5] == e1_at(60), str(e1_plan(E1_T)[5]))
e1_bill(E1_T, 70, kind="invoice.paid", status="active", seats=6, addons=["qld_electrical"])
_, r = e1_bill(E1_T, 65, kind="invoice.payment_failed", status="past_due", seats=6, addons=["qld_electrical"])
row = e1_plan(E1_T)
check("E1a: a late 'declined' arriving after the payment that followed it changes nothing",
      r["outcome"] == "older" and row[1] == "active" and row[5] is None, f"{r} {row[:6]}")

# Cancelling at the end of the period, and changing their mind.
e1_bill(E1_T, 80, cancel_at=E1_PERIOD, seats=6, addons=["qld_electrical"])
row = e1_plan(E1_T)
check("E1a: cancel_at and the period end land, and it's Pro until then",
      row[3] == E1_PERIOD and row[4] == E1_PERIOD and row[0] == "pro"
      and one(E1_U, "select public.team_entitlements(%s)", [E1_T])["cancel_at"] is not None, str(row[:6]))
e1_bill(E1_T, 85, cancel_at=None, seats=6, addons=["qld_electrical"])
check("E1a: …and un-cancelling clears it", e1_plan(E1_T)[4] is None)

# Add-ons: added, dropped, and the starter never touched.
_, r = e1_bill(E1_T, 90, seats=6, addons=["qld_electrical", "electrical_general", "vic_rental", "core", "nope"])
check("E1a: an add-on is added; the starter named as an add-on stays the starter",
      e1_packs(E1_T) == [("electrical_general", "addon"), ("qld_electrical", "addon"), ("vic_rental", "starter")]
      and r["packs_added"] == ["electrical_general"], f"{e1_packs(E1_T)} {r}")
check("E1a: …and a pack that doesn't exist, or core, is skipped and reported",
      r["unknown_packs"] == ["core", "nope"], str(r))
_, r = e1_bill(E1_T, 100, seats=6, addons=["electrical_general", "vic_rental"])
check("E1a: an add-on dropped from the subscription is removed",
      e1_packs(E1_T) == [("electrical_general", "addon"), ("vic_rental", "starter")] and r["packs_removed"] == ["qld_electrical"],
      f"{e1_packs(E1_T)} {r}")
check("E1a: …with a notice for the owners and admins",
      e1_notices(E1_T) == [{"packs": ["qld_electrical"], "reason": "addon_cancelled"}], str(e1_notices(E1_T)))
check("E1a: …the visit started under it stays", su("select count(*) from public.visits where team_id = %s and kind = 'qld_smoke_alarm'", [E1_T])[0][0] == 1)
refused("E1a: …but a new one under it is refused with the upgrade code", E1_U,
        "insert into public.visits (team_id, location_id, kind) values (%s, %s, 'qld_smoke_alarm')", [E1_T, E1_LOC2], sqlstate="PT402")

# A second subscription for the same team.
before, packs_before = e1_plan(E1_T), e1_packs(E1_T)
E1_OTHER, r = e1_bill(E1_T, 110, sub="sub_B", seats=1, addons=["av"])
check("E1a: an event about another subscription than the team's changes nothing, and is kept for M.D.",
      r["outcome"] == "other_subscription" and e1_plan(E1_T) == before and e1_packs(E1_T) == packs_before
      and e1_outcome(E1_OTHER) == "other_subscription", str(r))

# The subscription ends. Stripe still lists its items on a deleted subscription.
_, r = e1_bill(E1_T, 120, kind="customer.subscription.deleted", status="canceled", seats=6,
               addons=["electrical_general", "vic_rental"])
row = e1_plan(E1_T)
check("E1a: when it ends the team is on Free, the subscription cleared and the customer kept",
      row[:2] == ("free", "canceled") and row[7] is None and row[6] == "cus_A" and r["is_pro"] is False, f"{row[:8]} {r}")
check("E1a: …its add-ons are removed and the starter stays",
      e1_packs(E1_T) == [("vic_rental", "starter")], str(e1_packs(E1_T)))
check("E1a: …with a notice saying the subscription ended",
      e1_notices(E1_T)[-1] == {"packs": ["electrical_general"], "reason": "subscription_ended"}, str(e1_notices(E1_T)))
check("E1a: …and members, visits and sites stay",
      su("select count(*) from public.visits where team_id = %s", [E1_T])[0][0] == 1
      and su("select count(*) from public.team_members where team_id = %s", [E1_T])[0][0] == 1)

_, r = e1_bill(E1_T, 130, sub="sub_B", kind="checkout.session.completed", seats=2, addons=["av"])
row = e1_plan(E1_T)
check("E1a: the team's next subscription is taken up once the last one ended",
      r["outcome"] == "applied" and row[:3] == ("pro", "active", 2) and row[7] == "sub_B"
      and ("av", "addon") in e1_packs(E1_T), f"{r} {row[:8]}")
_, r = e1_bill(E1_T, 140, sub="sub_B", seats=None, addons=["av"])
row = e1_plan(E1_T)
check("E1a: a live subscription with no Pro seats in it isn't Pro, and add-ons need Pro",
      row[0] == "free" and r["is_pro"] is False and e1_packs(E1_T) == [("vic_rental", "starter")] and row[7] == "sub_B",
      f"{row[:8]} {e1_packs(E1_T)}")
e1_bill(E1_T, 150, sub="sub_B", seats=2, addons=["av"])
check("E1a: …and with them back it's Pro with its add-on again",
      e1_plan(E1_T)[0] == "pro" and ("av", "addon") in e1_packs(E1_T))
_, r = e1_bill(E1_T, 160, sub="sub_B", status="unpaid", seats=2, addons=["av"])
check("E1a: a status that isn't active, trialing or past due (unpaid here) is Free, without add-ons",
      e1_plan(E1_T)[0] == "free" and r["is_pro"] is False and e1_packs(E1_T) == [("vic_rental", "starter")])

# Two deliveries for one team at the same moment: the newer one is being applied,
# not committed yet, when an older one arrives. The older one has to wait, then
# see the newer one, rather than decide on what was there before.
E1_C1 = psycopg.connect(DSN, autocommit=True)
E1_C2 = psycopg.connect(DSN, autocommit=True)
e1_race = {}


def e1_second():
    try:
        with E1_C2.transaction():
            E1_C2.execute("set local role service_role")
            e1_race["second"] = E1_C2.execute(E1_CALL, e1_args(E1_T, 190, sub="sub_B", status="canceled")).fetchone()[0]
    except psycopg.Error as e:
        e1_race["second"] = f"{e.sqlstate}: {str(e).splitlines()[0]}"


with E1_C1.transaction():
    E1_C1.execute("set local role service_role")
    E1_C1.execute(E1_CALL, e1_args(E1_T, 200, sub="sub_B", seats=2, addons=["av"]))
    e1_thread = threading.Thread(target=e1_second)
    e1_thread.start()
    e1_thread.join(1.5)
    e1_race["waited"] = e1_thread.is_alive()
e1_thread.join(15)
E1_C1.close()
E1_C2.close()
check("E1a: two events for one team at once: the second waits for the first", e1_race["waited"])
check("E1a: …then sees it's older, and the newer state stands",
      isinstance(e1_race.get("second"), dict) and e1_race["second"]["outcome"] == "older"
      and e1_plan(E1_T)[:3] == ("pro", "active", 2) and ("av", "addon") in e1_packs(E1_T),
      f"{e1_race.get('second')} {e1_plan(E1_T)[:3]}")

# Comped: the legacy team. Its plan is Pro for free, permanently.
E1_COMPED = lambda: su("""select plan, status, seats, monthly_visit_limit, comped, cancel_at, past_due_since, current_period_end
                            from public.subscriptions where team_id = %s""", [T0])[0]
comped_before = E1_COMPED()
_, r = e1_bill(T0, 0, sub="sub_C", customer="cus_C", status="past_due", seats=2, cancel_at=E1_PERIOD,
               addons=["av", "vic_rental"])
check("E1a: a comped team's plan is never changed by Stripe",
      E1_COMPED() == comped_before and comped_before[:5] == ("pro", "active", None, None, True), str(E1_COMPED()))
check("E1a: …each team's events are ordered on their own (this one's first is older than the other team's last)",
      r["outcome"] == "applied", str(r))
check("E1a: …it can hold a paid add-on, and its comped pack stays comped",
      e1_packs(T0) == [("av", "comped"), ("vic_rental", "addon")]
      and su("select stripe_customer_id from public.subscriptions where team_id = %s", [T0])[0][0] == "cus_C", str(e1_packs(T0)))
# Stripe still lists its items on a deleted subscription.
_, r = e1_bill(T0, 10, sub="sub_C", customer="cus_C", status="canceled", addons=["av", "vic_rental"])
check("E1a: when that ends, the add-on goes and the comped pack and plan stay",
      E1_COMPED() == comped_before and e1_packs(T0) == [("av", "comped")] and r["is_pro"] is True, f"{e1_packs(T0)} {r}")

# A landlord's Pro holds no packs.
E1_L = one(E1_U, "select id from public.create_organisation('Billing Rentals', 'landlord')")
_, r = e1_bill(E1_L, 0, sub="sub_L", customer="cus_L", seats=1, addons=["av"])
check("E1a: a landlord account gets Pro, and no packs",
      e1_plan(E1_L)[:3] == ("pro", "active", 1) and e1_packs(E1_L) == [], f"{e1_plan(E1_L)[:3]} {e1_packs(E1_L)}")

# A team somehow without a plan row still gets one.
E1_BARE = one(E1_U, "select id from public.create_organisation('Billing Bare', 'provider', 'av')")
su("delete from public.subscriptions where team_id = %s", [E1_BARE])
_, r = e1_bill(E1_BARE, 0, sub="sub_D", customer="cus_D", seats=2)
check("E1a: a team with no plan row gets one, and the event applies to it",
      r["outcome"] == "applied" and e1_plan(E1_BARE)[:3] == ("pro", "active", 2), str(r))

# Events it can't place.
E1_NOBODY, r = e1_bill(uuid.uuid4(), 0, sub="sub_Z")
check("E1a: an event for a team that doesn't exist is kept, and changes nothing",
      r["outcome"] == "unknown_team" and e1_outcome(E1_NOBODY) == "unknown_team", str(r))
_, r = e1_bill(uuid.uuid4(), 0, sub="sub_Z", event=E1_NOBODY)
check("E1a: …sent again, it's a duplicate", r["outcome"] == "duplicate", str(r))
_, r = e1_bill(None, 0, sub="sub_Z")
check("E1a: …and so is one naming no team", r["outcome"] == "unknown_team", str(r))
for e1_missing, e1_given in (("event id", ["", "t", e1_at(0)]), ("event time", ["evt_y", "t", None])):
    try:
        as_service(E1_CALL, e1_given + [E1_T, "cus_A", "sub_B", "active", 2, None, None, None, []])
        check(f"E1a: a call with no {e1_missing} is refused", False, "it was allowed")
    except psycopg.Error as e:
        check(f"E1a: a call with no {e1_missing} is refused", e.sqlstate == "22023", f"{e.sqlstate}: {str(e).splitlines()[0]}")
check("E1a: all of it with no table privilege for the service-role key",
      su("""select not has_table_privilege('service_role', 'public.subscriptions', 'select, insert, update, delete')
                and not has_table_privilege('service_role', 'public.team_packs', 'select, insert, update, delete')
                and not has_table_privilege('service_role', 'public.team_notices', 'select, insert, update, delete')
                and not has_table_privilege('service_role', 'public.stripe_events', 'select, insert, update, delete')""")[0][0])

n = E1_EVENTS()
run_file(NEW / "0015_billing.sql")   # re-run last, after every other file's re-runs
run_file(NEW / "0023_paused_subscription.sql")   # and its later version of apply_billing()
_, r = e1_bill(E1_T, 0, event=E1_FIRST)
check("E1a: 0015 re-runs: the events applied are kept, so the first is still a duplicate",
      r["outcome"] == "duplicate" and E1_EVENTS() == n, str(r))
refused("E1a: …and still nobody but the webhook's key can call it", E1_U, E1_ONE, [E1_T], sqlstate="42501")

# ── E3a: "Pro ends" notices, a week and a day before (0016) ─────────────────
# queue_billing_notices() runs hourly as the cron job's role (here, the
# superuser). The plan rows are set straight, triggers off: what the webhook
# would have written, timed from now.
E3_RUN = "select public.queue_billing_notices()"


def e3_team(name, kind="provider"):
    owner = user(f"e3-{name.lower().replace(' ', '-')}@billing.test")
    starter = ", 'vic_rental'" if kind == "provider" else ""
    team = one(owner, f"select id from public.create_organisation(%s, '{kind}'{starter})", [name])
    return owner, team


def e3_set(team, cancel_in, status="active", plan="pro", comped=False, past_due_for=None):
    """Pro (or not), ending cancel_in from now (a timedelta, or None for not cancelling)."""
    su_raw("""update public.subscriptions
                 set plan = %s, status = %s, seats = 2, comped = %s,
                     cancel_at = now() + %s::interval,
                     past_due_since = now() - %s::interval
               where team_id = %s""", [plan, status, comped, cancel_in, past_due_for, team])


def e3_run():
    return su(E3_RUN)[0][0]["pro_ending"]


def e3_notices(team):
    """(stage, ends_at, once_key) for each 'pro_ending' notice, oldest first."""
    return su("""select n.payload->>'stage', (n.payload->>'ends_at')::timestamptz, n.once_key
                   from public.team_notices n
                  where n.team_id = %s and n.kind = 'pro_ending'
                  order by n.created_at, n.payload->>'stage' desc""", [team])


def e3_ends(team):
    return su("select cancel_at from public.subscriptions where team_id = %s", [team])[0][0]


E3_U, E3_T = e3_team("Ending Sparks")
refused("E3a: a signed-in owner can't run the reminders", E3_U, E3_RUN, sqlstate="42501")
refused("E3a: …nor can anyone signed out", None, E3_RUN, sqlstate="42501")
service_refused("E3a: …nor the service-role key", E3_RUN)
e3_run()   # whatever earlier blocks left within a week of ending, out of the way

e3_set(E3_T, timedelta(days=10))
e3_run()
check("E3a: Pro ending in 10 days: no notice yet", e3_notices(E3_T) == [], str(e3_notices(E3_T)))

e3_set(E3_T, timedelta(days=6))
n = e3_run()
rows = e3_notices(E3_T)
check("E3a: within 7 days: one 'week' notice, carrying the end date",
      n == 1 and len(rows) == 1 and rows[0][0] == "week" and rows[0][1] == e3_ends(E3_T)
      and rows[0][2].startswith("pro_ending:week:"), f"{n} {rows}")
check("E3a: …which the owner sees",
      one(E3_U, "select count(*) from public.team_notices where team_id = %s and kind = 'pro_ending'", [E3_T]) == 1)
n = e3_run()
check("E3a: run again: nothing more", n == 0 and len(e3_notices(E3_T)) == 1, f"{n} {e3_notices(E3_T)}")

e3_set(E3_T, timedelta(hours=20))
n = e3_run()
rows = e3_notices(E3_T)
check("E3a: in the last 24 hours: the 'day' notice", n == 1 and [r[0] for r in rows] == ["week", "day"], f"{n} {rows}")
n = e3_run()
check("E3a: …once", n == 0 and len(e3_notices(E3_T)) == 2, f"{n} {e3_notices(E3_T)}")

e3_set(E3_T, None)
e3_run()
e3_set(E3_T, timedelta(days=5))
n = e3_run()
rows = e3_notices(E3_T)
check("E3a: un-cancelled, then cancelled for another date: that date gets its own 'week' notice",
      n == 1 and len(rows) == 3 and rows[2][0] == "week" and rows[2][1] == e3_ends(E3_T), f"{n} {rows}")

_, E3_LATE = e3_team("Late Sparks")
e3_set(E3_LATE, timedelta(hours=10))
e3_run()
check("E3a: cancelled with hours left: only the 'day' notice", [r[0] for r in e3_notices(E3_LATE)] == ["day"],
      str(e3_notices(E3_LATE)))

_, E3_SHORT = e3_team("Short Sparks")
e3_set(E3_SHORT, timedelta(days=3))
e3_run()
check("E3a: cancelled with 3 days left: the 'week' notice at once", [r[0] for r in e3_notices(E3_SHORT)] == ["week"],
      str(e3_notices(E3_SHORT)))

_, E3_NONE = e3_team("Not Ending Sparks")
for what, kw in [("a comped team", dict(comped=True)),
                 ("a team on Free", dict(plan="free")),
                 ("a team past its 7 days of a declined card", dict(status="past_due", past_due_for=timedelta(days=8)))]:
    e3_set(E3_NONE, timedelta(days=3), **kw)
    e3_run()
    check(f"E3a: {what}, with an end date 3 days away: no notice", e3_notices(E3_NONE) == [], str(e3_notices(E3_NONE)))
e3_set(E3_NONE, timedelta(hours=-1))
e3_run()
check("E3a: an end that has passed: no notice", e3_notices(E3_NONE) == [], str(e3_notices(E3_NONE)))
e3_set(E3_NONE, timedelta(days=3), status="past_due", past_due_for=timedelta(days=2))
e3_run()
check("E3a: a team inside its 7 days of a declined card is still Pro, so it's told",
      [r[0] for r in e3_notices(E3_NONE)] == ["week"], str(e3_notices(E3_NONE)))

_, E3_LAND = e3_team("Ending Rentals", "landlord")
e3_set(E3_LAND, timedelta(days=2))
e3_run()
check("E3a: a landlord account's Pro ending is told too", [r[0] for r in e3_notices(E3_LAND)] == ["week"],
      str(e3_notices(E3_LAND)))

su("insert into public.team_notices (team_id, kind) values (%s, 'e3_plain'), (%s, 'e3_plain')", [E3_T, E3_T])
check("E3a: notices without a key are as before: any number",
      su("select count(*) from public.team_notices where team_id = %s and kind = 'e3_plain'", [E3_T])[0][0] == 2)
su("delete from public.team_notices where kind = 'e3_plain'")
refused("E3a: the owner can't change a notice's key", E3_U,
        "update public.team_notices set once_key = null where team_id = %s", [E3_T], sqlstate="42501")
refused("E3a: …or add one", E3_U,
        "insert into public.team_notices (team_id, kind, once_key) values (%s, 'pro_ending', 'x')", [E3_T], sqlstate="42501")

# Two runs at once (the cron job overrunning into the next, say): the second
# waits for the first's notice, then adds nothing.
_, E3_RACE = e3_team("Race Sparks")
e3_set(E3_RACE, timedelta(days=4))
E3_C1 = psycopg.connect(DSN, autocommit=True)
E3_C2 = psycopg.connect(DSN, autocommit=True)
e3_race = {}


def e3_second():
    try:
        with E3_C2.transaction():
            e3_race["second"] = E3_C2.execute(E3_RUN).fetchone()[0]
    except psycopg.Error as e:
        e3_race["second"] = f"{e.sqlstate}: {str(e).splitlines()[0]}"


with E3_C1.transaction():
    e3_race["first"] = E3_C1.execute(E3_RUN).fetchone()[0]
    e3_thread = threading.Thread(target=e3_second)
    e3_thread.start()
    e3_thread.join(1.5)
    e3_race["waited"] = e3_thread.is_alive()
e3_thread.join(15)
E3_C1.close()
E3_C2.close()
check("E3a: two runs at once: the second waits for the first", e3_race["waited"])
check("E3a: …and the notice goes once",
      e3_race["first"]["pro_ending"] == 1 and isinstance(e3_race.get("second"), dict)
      and e3_race["second"]["pro_ending"] == 0 and len(e3_notices(E3_RACE)) == 1,
      f"{e3_race} {e3_notices(E3_RACE)}")

n = su("select count(*) from public.team_notices where kind = 'pro_ending'")[0][0]
# Supabase grants every new function to anon, authenticated and service_role by
# name (default privileges), which this stub doesn't: grant them as it would,
# so the re-run has to take them away itself.
su("grant execute on function public.queue_billing_notices() to anon, authenticated, service_role")
run_file(NEW / "0016_billing_notices.sql")   # re-run last
check("E3a: 0016 re-runs: the notices stay, and running again adds nothing",
      su("select count(*) from public.team_notices where kind = 'pro_ending'")[0][0] == n and e3_run() == 0)
refused("E3a: …and with Supabase's default grants, still no signed-in user can run it", E3_U, E3_RUN, sqlstate="42501")
refused("E3a: …nor anyone signed out", None, E3_RUN, sqlstate="42501")
service_refused("E3a: …nor the service-role key", E3_RUN)
check("E3a: …which isn't even allowed to start it (without its missing table privileges to stop it)",
      su("""select not has_function_privilege('service_role', 'public.queue_billing_notices()', 'execute')
                and not has_function_privilege('authenticated', 'public.queue_billing_notices()', 'execute')
                and not has_function_privilege('anon', 'public.queue_billing_notices()', 'execute')""")[0][0])

# ── E3b: every hour, by Supabase Cron (0016) ────────────────────────────────
# This Postgres has no pg_cron, so first the file's own fallback, then a
# stand-in with the same cron.schedule() and cron.job as the real extension.


def verification(name):
    """The file's last statement, its verification query, as {column: value}."""
    text = (NEW / name).read_text()
    cur = db.execute(text[text.rindex("\nselect\n") + 1:])
    return dict(zip([d.name for d in cur.description], cur.fetchone()))


v = verification("0016_billing_notices.sql")
check("E3b: without pg_cron, 0016 still applies, and its check says nothing is scheduled",
      v["scheduled"] is False and v["nobody_else_can_run"] and v["once_key_unique"] and v["members_cannot_write"], str(v))

su("""create schema cron;
      create table cron.job (
        jobid    bigserial primary key,
        jobname  text unique,
        schedule text not null,
        command  text not null,
        active   boolean not null default true,
        username text not null default current_user);
      create table cron.job_run_details (runid bigserial primary key, end_time timestamptz);
      -- As pg_cron's: a name already there is replaced, not added again.
      create function cron.schedule(job_name text, schedule text, command text) returns bigint
      language sql as $$
        insert into cron.job (jobname, schedule, command) values (job_name, schedule, command)
        on conflict (jobname) do update set schedule = excluded.schedule, command = excluded.command
        returning jobid
      $$;""")
E3_JOBS = lambda: su("select jobname, schedule, command, username from cron.job order by jobname")
run_file(NEW / "0016_billing_notices.sql")
jobs = E3_JOBS()
check("E3b: with pg_cron, the reminders run at 7 minutes past every hour",
      ("pemcora-billing-notices", "7 * * * *", "select public.queue_billing_notices()") in [j[:3] for j in jobs], str(jobs))
check("E3b: …and the run history is trimmed daily", [j[0] for j in jobs] == ["pemcora-billing-notices", "pemcora-cron-history-cleanup"],
      str(jobs))
check("E3b: …and the file's check says so", verification("0016_billing_notices.sql")["scheduled"] is True)
owner = su("select pg_get_userbyid(proowner) from pg_proc where proname = 'queue_billing_notices'")[0][0]
check("E3b: the job runs as the role that owns the function, so it may run it",
      all(j[3] == owner for j in jobs), f"{owner} {jobs}")
run_file(NEW / "0016_billing_notices.sql")
check("E3b: re-running 0016 leaves one of each job", E3_JOBS() == jobs, str(E3_JOBS()))

# What the jobs run, run as they would be.
_, E3_CRON = e3_team("Cron Sparks")
e3_set(E3_CRON, timedelta(days=5))
su(next(j[2] for j in jobs if j[0] == "pemcora-billing-notices"))
check("E3b: the hourly job's command adds the notice", [r[0] for r in e3_notices(E3_CRON)] == ["week"], str(e3_notices(E3_CRON)))
su("insert into cron.job_run_details (end_time) values (now() - interval '40 days'), (now() - interval '20 days')")
su(next(j[2] for j in jobs if j[0] == "pemcora-cron-history-cleanup"))
check("E3b: the cleanup keeps the last 30 days of runs",
      su("select count(*) from cron.job_run_details where end_time > now() - interval '21 days'")[0][0] == 1
      and su("select count(*) from cron.job_run_details")[0][0] == 1)
su("drop schema cron cascade")

# ── E4a: "payment didn't go through" on days 0, 3 and 6 (0016) ─────────────


def e4_run():
    return su(E3_RUN)[0][0]["payment_failed"]


def e4_notices(team):
    """(stage, since, until) for each 'payment_failed' notice, oldest first."""
    return su("""select n.payload->>'stage', (n.payload->>'since')::timestamptz, (n.payload->>'until')::timestamptz
                   from public.team_notices n
                  where n.team_id = %s and n.kind = 'payment_failed'
                  order by n.created_at, n.payload->>'stage'""", [team])


def e4_since(team):
    return su("select past_due_since from public.subscriptions where team_id = %s", [team])[0][0]


def e4_declined(team, ago, cancel_in=None, **kw):
    """Past due since `ago` before now (a timedelta)."""
    e3_set(team, cancel_in, status="past_due", past_due_for=ago, **kw)


e3_run()   # whatever earlier blocks left past due, out of the way
E4_U, E4_T = e3_team("Declined Sparks")
e4_declined(E4_T, timedelta(minutes=5))
n = e4_run()
rows = e4_notices(E4_T)
check("E4a: a payment just declined: the day 0 notice, with when it failed and the deadline",
      n == 1 and len(rows) == 1 and rows[0][0] == "day0" and rows[0][1] == e4_since(E4_T)
      and rows[0][2] == e4_since(E4_T) + timedelta(days=7), f"{n} {rows}")
check("E4a: …which the owner sees",
      one(E4_U, "select count(*) from public.team_notices where team_id = %s and kind = 'payment_failed'", [E4_T]) == 1)
check("E4a: run again: nothing more", e4_run() == 0 and len(e4_notices(E4_T)) == 1)

e4_declined(E4_T, timedelta(minutes=5, seconds=40))
check("E4a: the failure time moved a little earlier (the invoice event after the subscription's): no second day 0",
      e4_run() == 0 and len(e4_notices(E4_T)) == 1, str(e4_notices(E4_T)))

e4_declined(E4_T, timedelta(days=3, hours=1))
check("E4a: day 3", e4_run() == 1 and [r[0] for r in e4_notices(E4_T)] == ["day0", "day3"], str(e4_notices(E4_T)))
e4_declined(E4_T, timedelta(days=6, hours=1))
check("E4a: day 6", e4_run() == 1 and [r[0] for r in e4_notices(E4_T)] == ["day0", "day3", "day6"], str(e4_notices(E4_T)))
check("E4a: …each once", e4_run() == 0 and len(e4_notices(E4_T)) == 3)
e4_declined(E4_T, timedelta(days=7, hours=1))
check("E4a: past the 7 days the team is on Free: nothing more", e4_run() == 0 and len(e4_notices(E4_T)) == 3)

e3_set(E4_T, None)
e3_run()
# Weeks pass: the first round's notices were about a failure a month ago.
su("""update public.team_notices
         set payload = jsonb_set(payload, '{since}', to_jsonb((payload->>'since')::timestamptz - interval '30 days'))
       where team_id = %s and kind = 'payment_failed'""", [E4_T])
e4_declined(E4_T, timedelta(minutes=1))
e3_run()
rows = e4_notices(E4_T)
check("E4a: paid, then declined again weeks later: day 0 again, for the new failure",
      len(rows) == 4 and rows[3][0] == "day0" and rows[3][1] == e4_since(E4_T), str(rows))

_, E4_LATE = e3_team("Late Declined Sparks")
e4_declined(E4_LATE, timedelta(days=4))
e3_run()
check("E4a: found on day 4: only day 3, not day 0 as well", [r[0] for r in e4_notices(E4_LATE)] == ["day3"],
      str(e4_notices(E4_LATE)))

_, E4_EARLY = e3_team("Nearly Day Three Sparks")
e4_declined(E4_EARLY, timedelta(days=2, hours=20))
e3_run()
check("E4a: on day 2 (68 hours in): day 0, not day 3 yet", [r[0] for r in e4_notices(E4_EARLY)] == ["day0"],
      str(e4_notices(E4_EARLY)))

_, E4_NONE = e3_team("Not Declined Sparks")
for what, kw in [("a team paying normally", dict(status="active")),
                 ("a comped team", dict(status="past_due", comped=True)),
                 ("a team on Free", dict(status="past_due", plan="free"))]:
    e3_set(E4_NONE, None, past_due_for=timedelta(hours=1), **kw)
    e3_run()
    check(f"E4a: {what}: no notice", e4_notices(E4_NONE) == [], str(e4_notices(E4_NONE)))
e4_declined(E4_NONE, timedelta(hours=1), cancel_in=timedelta(hours=-1))
e3_run()
check("E4a: a plan already ended: no notice", e4_notices(E4_NONE) == [], str(e4_notices(E4_NONE)))
e4_declined(E4_NONE, timedelta(hours=-2))
e3_run()
check("E4a: a failure time still ahead of the clock: nothing yet", e4_notices(E4_NONE) == [], str(e4_notices(E4_NONE)))

_, E4_BOTH = e3_team("Ending Declined Sparks")
e4_declined(E4_BOTH, timedelta(hours=2), cancel_in=timedelta(days=4))
r = su(E3_RUN)[0][0]
check("E4a: cancelled and declined: both reminders, in one run",
      r["payment_failed"] >= 1 and r["pro_ending"] >= 1
      and [x[0] for x in e4_notices(E4_BOTH)] == ["day0"] and [x[0] for x in e3_notices(E4_BOTH)] == ["week"], f"{r}")

_, E4_LAND = e3_team("Declined Rentals", "landlord")
e4_declined(E4_LAND, timedelta(hours=1))
e3_run()
check("E4a: a landlord account is told too", [r[0] for r in e4_notices(E4_LAND)] == ["day0"], str(e4_notices(E4_LAND)))

n = su("select count(*) from public.team_notices where kind in ('payment_failed', 'pro_ending')")[0][0]
run_file(NEW / "0016_billing_notices.sql")
check("E4a: 0016 re-runs: the notices stay, and running again adds nothing",
      su("select count(*) from public.team_notices where kind in ('payment_failed', 'pro_ending')")[0][0] == n
      and su(E3_RUN)[0][0] == {"pro_ending": 0, "payment_failed": 0})

# ── E5a: every notice emailed to the owners and admins (0017) ───────────────
# notify-admins (E5b) holds the service-role key, which by now has no table
# privilege at all (E1a took them away, as on the live project).
E5_CLAIM = "select * from public.claim_notice_emails(%s)"
E5_FINISH = "select public.finish_notice_email(%s, %s, %s)"


def e5_claim(limit=25):
    """What a run of notify-admins takes, as dicts."""
    with db.transaction():
        db.execute("set local role service_role")
        cur = db.execute(E5_CLAIM, [limit])
        cols = [d.name for d in cur.description]
        return [dict(zip(cols, r)) for r in cur.fetchall()]


def e5_finish(notice, outcome, error=None):
    return as_service(E5_FINISH, [notice, outcome, error])[0][0]


def e5_state(notice):
    return su("""select email_status, email_tries, email_claimed_until, emailed_at, email_error
                   from public.team_notices where id = %s""", [notice])[0]


def e5_notice(team, kind="packs_removed", payload=None):
    return su("insert into public.team_notices (team_id, kind, payload) values (%s, %s, %s) returning id",
              [team, kind, json.dumps(payload or {"packs": ["av"], "reason": "addon_cancelled"})])[0][0]


refused("E5a: a signed-in owner can't take notices to email", E3_U, E5_CLAIM, [25], sqlstate="42501")
refused("E5a: …nor anyone signed out", None, E5_CLAIM, [25], sqlstate="42501")
refused("E5a: …nor say how one went", E3_U, E5_FINISH, [uuid.uuid4(), "sent", None], sqlstate="42501")

# The notices already there when 0017 is first applied aren't emailed. Played
# by taking the columns off again, adding a notice, and applying it afresh.
for col in ("email_status", "email_tries", "email_claimed_until", "emailed_at", "email_error"):
    su(f"alter table public.team_notices drop column {col}")
E5_U, E5_T = e3_team("Notice Sparks")
E5_OLD = e5_notice(E5_T)
run_file(NEW / "0017_notice_emails.sql")
check("E5a: a notice already there when 0017 is first applied is skipped, not emailed",
      e5_state(E5_OLD)[0] == "skipped")
check("E5a: …and so is every other one already there",
      su("select count(*) from public.team_notices where email_status <> 'skipped'")[0][0] == 0)
E5_NEW = e5_notice(E5_T)
check("E5a: a notice added after is due an email", e5_state(E5_NEW)[0] == "pending")
run_file(NEW / "0017_notice_emails.sql")
check("E5a: re-running 0017 skips nothing more", e5_state(E5_NEW)[0] == "pending" and e5_state(E5_OLD)[0] == "skipped")
su("update public.team_notices set email_status = 'skipped' where id = %s", [E5_NEW])

# A team with an owner, an admin, a member and an admin who never confirmed.
e3_set(E5_T, None)
E5_ADMIN = user("E5-Admin@Billing.test")
E5_MEMBER = user("e5-member@billing.test")
E5_UNCONF = user("e5-unconfirmed@billing.test")
su("update auth.users set email_confirmed_at = null where id = %s", [E5_UNCONF])
for who, role in ((E5_ADMIN, "admin"), (E5_MEMBER, "member"), (E5_UNCONF, "admin")):
    su_raw("insert into public.team_members (team_id, user_id, role) values (%s, %s, %s)", [E5_T, who, role])
E5_OWNER_EMAIL = su("select email from auth.users where id = %s", [E5_U])[0][0]

n1 = e5_notice(E5_T)
rows = e5_claim()
check("E5a: notify-admins takes the notice due",
      len(rows) == 1 and rows[0]["notice_id"] == n1 and rows[0]["kind"] == "packs_removed"
      and rows[0]["payload"]["packs"] == ["av"] and rows[0]["tries"] == 1, str(rows))
check("E5a: …with its team",
      rows and rows[0]["team_id"] == E5_T and rows[0]["team_name"] == "Notice Sparks" and rows[0]["account_type"] == "provider")
check("E5a: …and the owners' and admins' confirmed addresses only (not a member's, not an unconfirmed one)",
      rows and rows[0]["recipients"] == sorted([E5_OWNER_EMAIL.lower(), "e5-admin@billing.test"]), str(rows and rows[0]["recipients"]))
check("E5a: …and no open visits for a notice that isn't about Pro ending", rows and rows[0]["open_visits"] == [])
check("E5a: a second run straight after doesn't take it again", e5_claim() == [])
check("E5a: sent: it's marked sent, with the time", e5_finish(n1, "sent") == "sent" and e5_state(n1)[0] == "sent" and e5_state(n1)[3] is not None)
check("E5a: …and never taken again", e5_claim() == [] and e5_state(n1)[0] == "sent")
check("E5a: saying so twice changes nothing", e5_finish(n1, "failed", "late") == "unchanged" and e5_state(n1)[0] == "sent")
check("E5a: an unknown notice: nothing", e5_finish(uuid.uuid4(), "sent") == "unchanged")
try:
    e5_finish(n1, "posted")
    check("E5a: an outcome that isn't sent, no_recipients or failed is refused", False, "it was allowed")
except psycopg.Error as e:
    check("E5a: an outcome that isn't sent, no_recipients or failed is refused", e.sqlstate == "22023", e.sqlstate)

# Pro ending: the open visits, as they are now.
_, E5_LOC1 = add_site(E5_U, E5_T, "Harbour Flats")
_, E5_LOC2 = add_site(E5_U, E5_T, "Done Flats")
start_visit(E5_U, E5_T, E5_LOC1, "vic_smoke_alarm")
start_visit(E5_U, E5_T, E5_LOC2, "vic_smoke_alarm", completed=True)
n2 = e5_notice(E5_T, "pro_ending", {"ends_at": "2026-12-01T00:00:00Z", "stage": "week"})
rows = e5_claim()
ov = rows[0]["open_visits"] if rows else None
check("E5a: Pro ending comes with the open visits, not the finished ones",
      ov is not None and len(ov) == 1 and ov[0]["client"] == "Harbour Flats" and ov[0]["address"] == "Harbour Flats St"
      and ov[0]["suburb"] == "Richmond" and ov[0]["workflow"] == "Smoke alarm safety check", str(ov))
e5_finish(n2, "sent")

# Failing: tried again later, then given up.
n3 = e5_notice(E5_T)
e5_claim()
check("E5a: failed: due again, but not straight away, with why",
      e5_finish(n3, "failed", "Resend said 503") == "pending" and e5_claim() == []
      and e5_state(n3)[4] == "Resend said 503", str(e5_state(n3)))
wait = e5_state(n3)[2] - su("select now()")[0][0]
check("E5a: …after 15 minutes", timedelta(minutes=14) < wait <= timedelta(minutes=15), str(wait))
for attempt in range(2, 6):
    su("update public.team_notices set email_claimed_until = now() - interval '1 second' where id = %s", [n3])
    rows = e5_claim()
    took = [r for r in rows if r["notice_id"] == n3]
    check(f"E5a: try {attempt} takes it again", len(took) == 1 and took[0]["tries"] == attempt, str(rows))
    e5_finish(n3, "failed", f"try {attempt}")
check("E5a: after the 5th failure it's given up, keeping the last reason",
      e5_state(n3)[0] == "gave_up" and e5_state(n3)[4] == "try 5", str(e5_state(n3)))
su("update public.team_notices set email_claimed_until = null where id = %s", [n3])
check("E5a: …and never taken again", e5_claim() == [])

n4 = e5_notice(E5_T)
e5_claim()
check("E5a: nobody to email: kept as skipped", e5_finish(n4, "no_recipients") == "skipped" and e5_claim() == [])

# A run that died mid-way: once its 10 minutes are up, the next run takes them.
n5 = e5_notice(E5_T)
e5_claim()
held = e5_state(n5)[2] - su("select now()")[0][0]
check("E5a: a notice taken is held for 10 minutes", timedelta(minutes=9) < held <= timedelta(minutes=10), str(held))
su("update public.team_notices set email_claimed_until = now() - interval '1 second' where id = %s", [n5])
rows = e5_claim()
check("E5a: …after which the next run takes it, as a second try",
      len(rows) == 1 and rows[0]["notice_id"] == n5 and rows[0]["tries"] == 2, str(rows))
e5_finish(n5, "sent")

# Oldest first, 25 at a time.
batch = [su("""insert into public.team_notices (team_id, kind, created_at)
               values (%s, 'packs_removed', now() - make_interval(secs => %s)) returning id""", [E5_T, 100 - i])[0][0]
         for i in range(30)]
first = e5_claim()
check("E5a: 25 at a time, oldest first", [r["notice_id"] for r in first] == batch[:25], f"{len(first)}")
check("E5a: …the rest on the next run", [r["notice_id"] for r in e5_claim()] == batch[25:])
for b in batch:
    e5_finish(b, "sent")

# Two runs at once: neither takes what the other has, and neither waits.
pair = [e5_notice(E5_T) for _ in range(4)]
E5_C1 = psycopg.connect(DSN, autocommit=True)
E5_C2 = psycopg.connect(DSN, autocommit=True)
with E5_C1.transaction():
    E5_C1.execute("set local role service_role")
    one_run = [r[0] for r in E5_C1.execute(E5_CLAIM, [2]).fetchall()]
    with E5_C2.transaction():
        E5_C2.execute("set local role service_role")
        E5_C2.execute("set local lock_timeout = '2s'")
        try:
            other_run = [r[0] for r in E5_C2.execute(E5_CLAIM, [10]).fetchall()]
        except psycopg.Error as e:
            other_run = f"{e.sqlstate}: {str(e).splitlines()[0]}"
E5_C1.close()
E5_C2.close()
check("E5a: two runs at once take different notices, without waiting",
      isinstance(other_run, list) and sorted(one_run + other_run) == sorted(pair) and not set(one_run) & set(other_run),
      f"{one_run} {other_run}")
for p in pair:
    e5_finish(p, "sent")

refused("E5a: an owner reads the team's notices but can't mark one emailed", E5_U,
        "update public.team_notices set email_status = 'sent' where team_id = %s", [E5_T], sqlstate="42501")
check("E5a: …and a member who isn't an owner or admin sees none of them",
      one(E5_MEMBER, "select count(*) from public.team_notices where team_id = %s", [E5_T]) == 0)

# ── E5a: every 5 minutes (0017) ──
v = verification("0017_notice_emails.sql")
check("E5a: without pg_cron, pg_net and Vault, 0017 still applies, and says nothing is scheduled",
      v["scheduled"] is False and v["secret_made"] is False and v["function_can_call"] and v["others_cannot_call"]
      and v["members_cannot_write"], str(v))

su("""create schema cron;
      create table cron.job (
        jobid    bigserial primary key,
        jobname  text unique,
        schedule text not null,
        command  text not null,
        active   boolean not null default true,
        username text not null default current_user);
      create function cron.schedule(job_name text, schedule text, command text) returns bigint
      language sql as $$
        insert into cron.job (jobname, schedule, command) values (job_name, schedule, command)
        on conflict (jobname) do update set schedule = excluded.schedule, command = excluded.command
        returning jobid
      $$;
      create schema net;
      create table net.calls (id bigserial primary key, url text, headers jsonb, body jsonb, timeout int);
      create function net.http_post(url text, body jsonb default '{}', params jsonb default '{}',
                                    headers jsonb default '{}', timeout_milliseconds int default 5000)
      returns bigint language sql as $$
        insert into net.calls (url, headers, body, timeout) values (url, headers, body, timeout_milliseconds) returning id
      $$;
      create schema vault;
      create table vault.secrets (id uuid primary key default gen_random_uuid(), name text unique, secret text,
                                  description text);
      create view vault.decrypted_secrets as select id, name, secret as decrypted_secret, description from vault.secrets;
      create function vault.create_secret(new_secret text, new_name text default null, new_description text default '')
      returns uuid language sql as $$
        insert into vault.secrets (name, secret, description) values (new_name, new_secret, new_description) returning id
      $$;""")
run_file(NEW / "0017_notice_emails.sql")
E5_SECRET = lambda: su("select decrypted_secret from vault.decrypted_secrets where name = 'notify_admins_secret'")
secret = E5_SECRET()
job = su("select schedule, command, username from cron.job where jobname = 'pemcora-notify-admins'")
check("E5a: with them, a random secret is made in Vault", len(secret) == 1 and len(secret[0][0]) == 64, str(len(secret)))
check("E5a: …and notify-admins is called every 5 minutes",
      len(job) == 1 and job[0][0] == "*/5 * * * *"
      and "https://ygqcmlzanegqjmpbkbwc.supabase.co/functions/v1/notify-admins" in job[0][1], str(job))
check("E5a: …the job reading the secret from Vault, never holding it", secret and secret[0][0] not in job[0][1])
check("E5a: …and the file's check says so", verification("0017_notice_emails.sql")["scheduled"] is True
      and verification("0017_notice_emails.sql")["secret_made"] is True)
run_file(NEW / "0017_notice_emails.sql")
check("E5a: re-running keeps the same secret and one job",
      E5_SECRET() == secret and su("select count(*) from cron.job where jobname = 'pemcora-notify-admins'")[0][0] == 1)
su(job[0][1])
call = su("select url, headers, timeout from net.calls order by id desc limit 1")
check("E5a: the job's call goes to notify-admins with the secret",
      call and call[0][0].endswith("/functions/v1/notify-admins") and call[0][1].get("x-notify-secret") == secret[0][0]
      and call[0][2] == 30000, str(call and call[0][0]))
su("drop schema cron cascade; drop schema net cascade; drop schema vault cascade")

# Supabase's default grants, put back, so the re-run has to take them away itself.
su("grant execute on function public.claim_notice_emails(int), public.finish_notice_email(uuid, text, text) to anon, authenticated")
# …and the function's key without its own, so the file has to grant it, not lean on a default.
su("revoke execute on function public.claim_notice_emails(int), public.finish_notice_email(uuid, text, text) from service_role")
n = su("select count(*) from public.team_notices where email_status = 'sent'")[0][0]
run_file(NEW / "0017_notice_emails.sql")
check("E5a: 0017 re-runs: what was emailed stays emailed", su("select count(*) from public.team_notices where email_status = 'sent'")[0][0] == n)
check("E5a: …and the function's key may call both again",
      su("""select has_function_privilege('service_role', 'public.claim_notice_emails(int)', 'execute')
                and has_function_privilege('service_role', 'public.finish_notice_email(uuid, text, text)', 'execute')""")[0][0])
refused("E5a: …and still only the function's key can take notices", E3_U, E5_CLAIM, [25], sqlstate="42501")
refused("E5a: …or say how one went, signed out", None, E5_FINISH, [uuid.uuid4(), "sent", None], sqlstate="42501")

# ── E6: create_team() and the AV fallback retired (0018) ────────────────────
# The re-run blocks above put 0006's create_team() back, as re-running 0006
# would on the live project; 0018 says to run it again after, so that's first.
E6_LEGACY_PACKS = su("select pack_id, source from public.team_packs where team_id = %s order by 1", [T0])
E6_TEAMS = su("select count(*) from public.teams")[0][0]
run_file(NEW / "0018_retire_create_team.sql")
v = verification("0018_retire_create_team.sql")
check("E6: 0018's check: create_team retired, no AV fallback, sign-up open",
      v["create_team_retired"] and v["no_av_fallback"] and v["signup_open"], str(v))
check("E6: teams that exist keep their packs, and none is added or removed",
      su("select pack_id, source from public.team_packs where team_id = %s order by 1", [T0]) == E6_LEGACY_PACKS
      and su("select count(*) from public.teams")[0][0] == E6_TEAMS, str(E6_LEGACY_PACKS))
refused("E6: create_team() is closed to a signed-in person", E1_U, "select public.create_team('Old way', '')", sqlstate="42501")
try:
    su("select public.create_team('Old way', '')")
    check("E6: …and even run directly it only refuses", False, "it made a team")
except psycopg.Error as e:
    check("E6: …and even run directly it only refuses", e.sqlstate == "0A000" and "retired" in str(e), e.sqlstate)

E6_U = user("e6-sparky@retire.test")
E6_T, E6_CODE = act(E6_U, "select id, invite_code from public.create_organisation('Sparks Direct', 'provider', 'vic_rental')")[0]
check("E6: a new provider team has its starter pack only, never AV",
      su("select pack_id, source from public.team_packs where team_id = %s", [E6_T]) == [("vic_rental", "starter")])
check("E6: …on Free, owned by its maker, with a long join code",
      su("select plan from public.subscriptions where team_id = %s", [E6_T])[0][0] == "free"
      and su("select role from public.team_members where team_id = %s and user_id = %s", [E6_T, E6_U])[0][0] == "owner"
      and su("select account_type from public.teams where id = %s", [E6_T])[0][0] == "provider" and len(E6_CODE) >= 12)
check("E6: …with its settings, the maker's preferences, and the rows create_team() made, plus the pack's own",
      su("select count(*) from public.team_settings where team_id = %s", [E6_T])[0][0] == 1
      and su("select count(*) from public.member_prefs where team_id = %s and user_id = %s", [E6_T, E6_U])[0][0] == 1
      and {k for (k,) in su("select kind from public.team_templates where team_id = %s", [E6_T])}
      == {"maintenance", "commissioning", "custom", "vic_electrical_safety", "vic_smoke_alarm"})
ent = one(E6_U, "select public.team_entitlements(%s)", [E6_T])
check("E6: …and the app sees core and the starter", ent["packs"] == ["core", "vic_rental"], json.dumps(ent))
_, E6_LOC = add_site(E6_U, E6_T, "Retire House")
start_visit(E6_U, E6_T, E6_LOC, "vic_smoke_alarm")
check("E6: …and can start a visit under it", su("select count(*) from public.visits where team_id = %s", [E6_T])[0][0] == 1)

E6_AV, _ = act(user("e6-av@retire.test"), "select id, invite_code from public.create_organisation('AV Direct', 'provider', 'av')")[0]
check("E6: an AV team gets AV because it chose it", su("select pack_id from public.team_packs where team_id = %s", [E6_AV]) == [("av",)])
E6_LL = one(user("e6-landlord@retire.test"), "select id from public.create_organisation('Retire Rentals', 'landlord')")
check("E6: a landlord account: no packs at all, its plan row, Free",
      su("select count(*) from public.team_packs where team_id = %s", [E6_LL])[0][0] == 0
      and su("select plan from public.subscriptions where team_id = %s", [E6_LL])[0][0] == "free")
E6_SIX = one(user("e6-signup@retire.test"),
             "select id from public.create_organisation('Signup Sparks', 'provider', 'qld_electrical', '', 'QLD', array['av'])")
check("E6: the sign-up screen's call (0008's) still works, noting its add-on",
      su("select pack_id from public.team_packs where team_id = %s", [E6_SIX]) == [("qld_electrical",)]
      and su("select state, addons_wanted from public.teams where id = %s", [E6_SIX])[0] == ("QLD", ["av"]))

refused("E6: a provider must still choose its pack", E6_U, "select public.create_organisation('No Pack', 'provider')",
        contains="Choose the pack")
refused("E6: …and be a provider, landlord or agency", E6_U, "select public.create_organisation('Odd', 'shop', 'av')",
        contains="provider, a landlord or an agency")
refused("E6: nobody signed out can make one", None, "select public.create_organisation('Anon', 'provider', 'av')", sqlstate="42501")
try:
    su("select public.create_organisation('No one', 'provider', 'av')")
    check("E6: …nor a call with no one signed in behind it", False, "it was allowed")
except psycopg.Error as e:
    check("E6: …nor a call with no one signed in behind it", "Not authenticated" in str(e), str(e).splitlines()[0])

E6_RAW = su("insert into public.teams (name, invite_code) values ('Made by hand', 'HANDMADE1234') returning id")[0][0]
check("E6: a team made any other way gets its Free plan row and no pack",
      su("select plan from public.subscriptions where team_id = %s", [E6_RAW])[0][0] == "free"
      and su("select count(*) from public.team_packs where team_id = %s", [E6_RAW])[0][0] == 0)

# Supabase's default grants, put back, so the re-run has to close it itself.
su("grant execute on function public.create_organisation(text, text, text, text) to anon")
run_file(NEW / "0018_retire_create_team.sql")
refused("E6: re-run with the default grants back, still nobody signed out can make a team", None,
        "select public.create_organisation('Anon', 'provider', 'av')", sqlstate="42501")
check("E6: 0018 re-runs, changing nothing",
      verification("0018_retire_create_team.sql")["create_team_retired"]
      and su("select pack_id from public.team_packs where team_id = %s", [E6_T]) == [("vic_rental",)])

# ── E6: a visit keeps the site it was done at (0019) ────────────────────────
# M.D.'s re-use test: a Free team with its inspection used renamed a site and
# sent last month's visit there as a report for the new address. Limits are on.
E6S_SEND = "select site, completed_on from public.send_report(%s, %s, '{}'::jsonb)"


def e6s_site(visit):
    return su("select site from public.visits where id = %s", [visit])[0][0]


def e6s_rename(uid, loc, address, suburb="Fitzroy"):
    act(uid, "update public.locations set address = %s, suburb = %s where id = %s", [address, suburb, loc])


def e6s_history(visit, days):
    """Finished `days` ago, as history (triggers off)."""
    su_raw("""update public.visits set started_at = now() - make_interval(days => %s), completed_at = now() - make_interval(days => %s),
                     first_completed_at = now() - make_interval(days => %s), completion_recorded_at = now() - make_interval(days => %s)
               where id = %s""", [days, days, days, days, visit])


E6S_U, E6S_T = e3_team("Site Sparks")
_, E6S_L1 = add_site(E6S_U, E6S_T, "Old House")
_, E6S_L2 = add_site(E6S_U, E6S_T, "Other House")
E6S_V = start_visit(E6S_U, E6S_T, E6S_L1, "vic_smoke_alarm")
OLD_SITE = {"address": "Old House St", "suburb": "Richmond", "city": "", "state": "", "postcode": ""}
check("E6: a visit keeps the site it starts at", e6s_site(E6S_V) == OLD_SITE, str(e6s_site(E6S_V)))
e6s_rename(E6S_U, E6S_L1, "Old House St", "Richmond North")
check("E6: …and follows a fix to the site while it hasn't been finished",
      e6s_site(E6S_V)["suburb"] == "Richmond North")
e6s_rename(E6S_U, E6S_L1, "Old House St", "Richmond")
refused("E6: nobody signed in can change a visit's site", E6S_U,
        "update public.visits set site = '{\"address\": \"99 Brand New St\"}'::jsonb where id = %s", [E6S_V], sqlstate="23514")
check("E6: …though sending the same one back (an upsert) is fine",
      act(E6S_U, "update public.visits set site = site, technician = 'Sam' where id = %s returning technician", [E6S_V]) == [("Sam",)])
E6S_FAKE = uuid.uuid4()
su_raw("delete from public.team_usage where team_id = %s", [E6S_T])
act(E6S_U, """insert into public.visits (id, team_id, location_id, kind, site)
              values (%s, %s, %s, 'vic_electrical_safety', '{"address": "Somewhere Else"}'::jsonb)""", [E6S_FAKE, E6S_T, E6S_L2])
check("E6: a new visit's site is the database's copy, whatever the app sends",
      e6s_site(E6S_FAKE)["address"] == "Other House St", str(e6s_site(E6S_FAKE)))
su_raw("delete from public.visits where id = %s", [E6S_FAKE])

# The re-use test itself: last month's visit, this month's inspection used.
act(E6S_U, "update public.visits set completed_at = now() where id = %s", [E6S_V])
e6s_history(E6S_V, 40)
su_raw("delete from public.team_usage where team_id = %s", [E6S_T])
start_visit(E6S_U, E6S_T, E6S_L2, "vic_smoke_alarm", completed=True)
refused("E6: (the Free team has used this month's inspection)", E6S_U,
        "insert into public.visits (team_id, location_id, kind) values (%s, %s, 'vic_smoke_alarm')", [E6S_T, E6S_L1], sqlstate="PT402")
e6s_rename(E6S_U, E6S_L1, "99 Brand New St")
check("E6: renaming the site leaves last month's visit at the old address", e6s_site(E6S_V) == OLD_SITE, str(e6s_site(E6S_V)))
row = act(E6S_U, E6S_SEND, [E6S_V, "landlord-a@site.test"])[0]
check("E6: …so a report sent from it is for the old address, not the new one",
      row[0]["address"] == "Old House St" and row[0]["suburb"] == "Richmond", str(row))
act(E6S_U, "update public.visits set completed_at = null where id = %s", [E6S_V])
act(E6S_U, "update public.visits set completed_at = now() where id = %s", [E6S_V])
row = act(E6S_U, E6S_SEND, [E6S_V, "landlord-b@site.test"])[0]
check("E6: …and reopened, finished and sent again, still the old address, with its old date",
      row[0]["address"] == "Old House St" and row[1] < date.today() - timedelta(days=30), str(row))
check("E6: …while the renamed site itself is as it was edited",
      su("select address from public.locations where id = %s", [E6S_L1])[0][0] == "99 Brand New St")

# A typo noticed straight away can still be fixed, until a report goes out.
_, E6S_L3 = add_site(E6S_U, E6S_T, "Typo House")
su_raw("delete from public.team_usage where team_id = %s", [E6S_T])
E6S_W = start_visit(E6S_U, E6S_T, E6S_L3, "vic_electrical_safety", completed=True)
e6s_rename(E6S_U, E6S_L3, "Typo House Rd", "Richmond")
check("E6: finished today, nothing sent: a fix to the site still reaches the visit", e6s_site(E6S_W)["address"] == "Typo House Rd")
act(E6S_U, E6S_SEND, [E6S_W, "landlord-c@site.test"])
e6s_rename(E6S_U, E6S_L3, "Somewhere Else Rd")
check("E6: once a report has gone out, the visit keeps the address it went out with", e6s_site(E6S_W)["address"] == "Typo House Rd")

_, E6S_L4 = add_site(E6S_U, E6S_T, "Export House")
su_raw("delete from public.team_usage where team_id = %s", [E6S_T])
E6S_X = start_visit(E6S_U, E6S_T, E6S_L4, "vic_electrical_safety", completed=True)
act(E6S_U, "insert into public.visit_exports (team_id, visit_id, revision, filename) values (%s, %s, 1, 'a.pdf')", [E6S_T, E6S_X])
e6s_rename(E6S_U, E6S_L4, "Elsewhere St")
check("E6: …and so once it has been exported", e6s_site(E6S_X)["address"] == "Export House St")

_, E6S_L5 = add_site(E6S_U, E6S_T, "Week House")
su_raw("delete from public.team_usage where team_id = %s", [E6S_T])
E6S_Y = start_visit(E6S_U, E6S_T, E6S_L5, "vic_electrical_safety", completed=True)
e6s_history(E6S_Y, 8)
e6s_rename(E6S_U, E6S_L5, "Later St")
check("E6: …and so 7 days after it was finished, sent or not", e6s_site(E6S_Y)["address"] == "Week House St")

# Every visit already there gets its site, once; a re-run keeps what's kept.
su_raw("update public.visits set site = null where id = %s", [E6S_Y])
run_file(NEW / "0019_visit_site.sql")
v = verification("0019_visit_site.sql")
check("E6: 0019's check: every visit has its site, kept, closed to members, copied to reports",
      v["every_visit_has_site"] and v["kept_on_start"] and v["members_cannot_change"] and v["reports_copy_it"], str(v))
check("E6: a visit without one gets the site as it is now", e6s_site(E6S_Y)["address"] == "Later St")
check("E6: …and a re-run doesn't move one that's kept", e6s_site(E6S_V) == OLD_SITE and e6s_site(E6S_W)["address"] == "Typo House Rd")
check("E6: no visit anywhere is left without its site", su("select count(*) from public.visits where site is null")[0][0] == 0)

# ── E6c: the pre-E6 review's billing fixes (0015, 0016, 0019) ───────────────
print("\n— Step E6c: add-ons follow Pro, an ended subscription stays ended, paused, and a send racing a rename")
E6C_CALL = E1_CALL[:-1] + ", p_paused => %s::boolean)"


def e6c_bill(team, at, paused=False, period=None, no_period=False, **kw):
    """One event as E1a's, with whether the subscription is paused and its own period end (or none)."""
    args = e1_args(team, at, **kw)
    if period is not None or no_period:
        args[8] = period
    args.append(paused)
    return args[0], as_service(E6C_CALL, args)[0][0]


def e6c_pro(team):
    return su("select public.team_is_pro(%s)", [team])[0][0]


def e6c_paused(team):
    return su("select status, paused_until from public.subscriptions where team_id = %s", [team])[0]


v = verification("0015_billing.sql")
check("E6c: 0015's check: one shape of apply_billing(), the webhook's alone, and paused ends Pro",
      v["webhook_can_call"] and v["others_cannot_call"] and v["one_shape"] and v["paused_ends_pro"], str(v))

# M1 — add-ons follow Pro, not just a live subscription.
M1_U, M1_T = e3_team("Lapsed Sparks")
_, M1_L = add_site(M1_U, M1_T, "Lapsed House")
_, r = e6c_bill(M1_T, 0, sub="sub_m1", customer="cus_m1", seats=1, addons=["qld_electrical"])
check("E6c: (Pro with an add-on)", r["is_pro"] is True and ("qld_electrical", "addon") in e1_packs(M1_T), str(r))
M1_NINE = su("select date_trunc('second', now()) - interval '9 days'")[0][0]
_, r = e6c_bill(M1_T, 10, sub="sub_m1", customer="cus_m1", kind="invoice.payment_failed", status="past_due", seats=1,
                past_due_since=M1_NINE, addons=["qld_electrical", "electrical_general", "av"])
check("E6c (M1): past day 7 of a declined card the team is Free, and an event naming more packs adds none",
      r["is_pro"] is False and r["packs_added"] == [] and e1_packs(M1_T) == [("vic_rental", "starter")], f"{r} {e1_packs(M1_T)}")
check("E6c (M1): …and the add-on it had goes, with the notice that Pro ended",
      r["packs_removed"] == ["qld_electrical"]
      and e1_notices(M1_T)[-1] == {"packs": ["qld_electrical"], "reason": "subscription_ended"}, str(e1_notices(M1_T)))
_, r = e6c_bill(M1_T, 20, sub="sub_m1", customer="cus_m1", kind="invoice.paid", seats=1, addons=["qld_electrical"])
check("E6c (M1): paid, it's Pro again with its add-on back",
      r["is_pro"] is True and ("qld_electrical", "addon") in e1_packs(M1_T), f"{r} {e1_packs(M1_T)}")
_, r = e6c_bill(M1_T, 30, sub="sub_m1", customer="cus_m1", kind="invoice.payment_failed", status="past_due", seats=1,
                past_due_since=e1_at(30), addons=["qld_electrical"])
check("E6c (M1): inside the 7 days of a declined card it keeps its add-on, as before",
      r["is_pro"] is True and ("qld_electrical", "addon") in e1_packs(M1_T), f"{r} {e1_packs(M1_T)}")

# …and at the moment a visit starts, without waiting for Stripe's next event.
su("update public.subscriptions set past_due_since = now() - interval '8 days' where team_id = %s", [M1_T])
check("E6c: (day 8 by the clock: Free, the add-on row still there)",
      not e6c_pro(M1_T) and ("qld_electrical", "addon") in e1_packs(M1_T))
refused("E6c (M1): a visit under the add-on is refused once Pro has lapsed, with the upgrade code", M1_U,
        "insert into public.visits (team_id, location_id, kind) values (%s, %s, 'qld_smoke_alarm')", [M1_T, M1_L],
        contains="does not have", sqlstate="PT402")
start_visit(M1_U, M1_T, M1_L, "vic_smoke_alarm")
check("E6c (M1): …while its starter pack still starts one", su(
    "select count(*) from public.visits where team_id = %s and kind = 'vic_smoke_alarm'", [M1_T])[0][0] == 1)
su("insert into public.team_packs (team_id, pack_id, source) values (%s, 'qld_electrical', 'addon')", [T0])
E6C_T0V = act(O, "insert into public.visits (team_id, location_id, kind) values (%s, %s, 'qld_smoke_alarm') returning id", [T0, L0])[0][0]
check("E6c (M1): a comped team (Pro for free) starts a visit under a paid add-on", E6C_T0V is not None)
su_raw("delete from public.visits where id = %s", [E6C_T0V])
su("delete from public.team_packs where team_id = %s and pack_id = 'qld_electrical'", [T0])

# L2 — an ended subscription stays ended.
L2_U, L2_T = e3_team("Ended Sparks")
e6c_bill(L2_T, 0, sub="sub_l2", customer="cus_l2", seats=2, addons=["qld_electrical"])
e6c_bill(L2_T, 30, sub="sub_l2", customer="cus_l2", kind="customer.subscription.deleted", status="canceled", seats=2,
         addons=["qld_electrical"])
check("E6c: (the subscription ended: Free, no add-on)",
      e1_plan(L2_T)[:2] == ("free", "canceled") and e1_packs(L2_T) == [("vic_rental", "starter")])
L2_STALE, r = e6c_bill(L2_T, 30, sub="sub_l2", customer="cus_l2", kind="invoice.payment_failed", status="past_due",
                       seats=2, past_due_since=e1_at(30), addons=["qld_electrical"])
row = e1_plan(L2_T)
check("E6c (L2): a stale read of the same second, applied after the end, changes nothing and is kept as older",
      r["outcome"] == "older" and e1_outcome(L2_STALE) == "older" and row[:2] == ("free", "canceled") and row[7] is None
      and e1_packs(L2_T) == [("vic_rental", "starter")] and not e6c_pro(L2_T), f"{r} {row[:8]}")
_, r = e6c_bill(L2_T, 40, sub="sub_l2", customer="cus_l2", status="active", seats=2)
check("E6c (L2): …nor does anything later about that subscription", r["outcome"] == "older" and e1_plan(L2_T)[0] == "free", str(r))
_, r = e6c_bill(L2_T, 50, sub="sub_l2b", customer="cus_l2", kind="checkout.session.completed", seats=1)
check("E6c (L2): …while the team's next subscription is taken up as before",
      r["outcome"] == "applied" and e1_plan(L2_T)[:3] == ("pro", "active", 1), str(r))
e6c_bill(L2_T, 60, sub="sub_l2b", customer="cus_l2", status="incomplete_expired", seats=1)
_, r = e6c_bill(L2_T, 60, sub="sub_l2b", customer="cus_l2", status="active", seats=1)
check("E6c (L2): incomplete_expired is final too", r["outcome"] == "older" and e1_plan(L2_T)[0] == "free", str(r))
_, r = e6c_bill(L2_T, 70, sub="sub_l2c", customer="cus_l2", status="unpaid", seats=1)
_, r = e6c_bill(L2_T, 80, sub="sub_l2c", customer="cus_l2", kind="invoice.paid", status="active", seats=1)
check("E6c (L2): unpaid isn't final: paid afterwards, it's Pro again",
      r["outcome"] == "applied" and e1_plan(L2_T)[:2] == ("pro", "active"), str(r))

# S1 — paused in Stripe: Pro until the end of the period it was paused in.
S1_U, S1_T = e3_team("Paused Sparks")
_, S1_L = add_site(S1_U, S1_T, "Paused House")
S1_END = su("select date_trunc('second', now()) + interval '3 days'")[0][0]
e6c_bill(S1_T, 0, sub="sub_s1", customer="cus_s1", seats=2, addons=["qld_electrical"], period=S1_END)
_, r = e6c_bill(S1_T, 10, paused=True, sub="sub_s1", customer="cus_s1", seats=2, addons=["qld_electrical"], period=S1_END)
check("E6c (S1): paused in Stripe: still Pro, with its add-on, until the end of that period",
      r["is_pro"] is True and e6c_paused(S1_T) == ("active", S1_END) and ("qld_electrical", "addon") in e1_packs(S1_T),
      f"{r} {e6c_paused(S1_T)}")
_, r = e6c_bill(S1_T, 20, paused=True, sub="sub_s1", customer="cus_s1", seats=2, addons=["qld_electrical"],
                period=S1_END + timedelta(days=30))
check("E6c (S1): Stripe rolling the period on while paused doesn't move the end later",
      e6c_paused(S1_T)[1] == S1_END, str(e6c_paused(S1_T)))
n = su("select count(*) from public.team_notices where team_id = %s and kind = 'pro_ending'", [S1_T])[0][0]
su(E3_RUN)
check("E6c (S1): the hourly job gives the owners and admins the week's 'Pro ends' notice for that date",
      [(s, e) for (s, e, _) in e3_notices(S1_T)][n:] == [("week", S1_END)], str(e3_notices(S1_T)))
check("E6c (S1): …and the app still sees Pro", one(S1_U, "select public.team_entitlements(%s)", [S1_T])["is_pro"] is True)
_, r = e6c_bill(S1_T, 30, sub="sub_s1", customer="cus_s1", seats=2, addons=["qld_electrical"], period=S1_END + timedelta(days=30))
check("E6c (S1): resumed, the end is cleared and it's Pro as before",
      r["is_pro"] is True and e6c_paused(S1_T) == ("active", None), str(e6c_paused(S1_T)))
S1_PAST = su("select date_trunc('second', now()) - interval '1 hour'")[0][0]
_, r = e6c_bill(S1_T, 40, paused=True, sub="sub_s1", customer="cus_s1", seats=2, addons=["qld_electrical"], period=S1_PAST)
check("E6c (S1): paused past the end of its period: Free, and the add-on goes as Pro ended",
      r["is_pro"] is False and e1_packs(S1_T) == [("vic_rental", "starter")]
      and e1_notices(S1_T)[-1] == {"packs": ["qld_electrical"], "reason": "subscription_ended"}, f"{r} {e1_notices(S1_T)}")
refused("E6c (S1): …so a visit under that pack is refused", S1_U,
        "insert into public.visits (team_id, location_id, kind) values (%s, %s, 'qld_smoke_alarm')", [S1_T, S1_L],
        sqlstate="PT402")
S1B_U, S1B_T = e3_team("Paused Status Sparks")
_, r = e6c_bill(S1B_T, 0, sub="sub_s1b", customer="cus_s1b", status="paused", seats=1, period=S1_END)
check("E6c (S1): Stripe's own 'paused' status is the same: kept as active, Pro until the period's end",
      r["outcome"] == "applied" and r["is_pro"] is True and e1_plan(S1B_T)[0] == "pro"
      and e6c_paused(S1B_T) == ("active", S1_END), f"{r} {e6c_paused(S1B_T)}")
_, r = e6c_bill(S1B_T, 20, sub="sub_s1b", customer="cus_s1b", status="active", seats=1, period=S1_END + timedelta(days=30))
check("E6c (S1): …and active again, the end is cleared", e6c_paused(S1B_T) == ("active", None), str(e6c_paused(S1B_T)))
_, r = e6c_bill(S1B_T, 30, paused=True, sub="sub_s1b", customer="cus_s1b", seats=1, no_period=True)
check("E6c (S1): paused with no period end known: Pro ends at once, not never",
      r["is_pro"] is False and e6c_paused(S1B_T)[1] is not None, f"{r} {e6c_paused(S1B_T)}")

# S2 — the address lookup is the triggers' alone.
service_refused("E6c (S2): the service-role key can't look up a site's address by id",
                "select public._site_of(%s)", [L0])
check("E6c (S2): …and 0019's check says so", verification("0019_visit_site.sql")["lookup_closed"])

# L1 — a report sent at the same moment as the site is renamed.
L1_U, L1_T = e3_team("Race Sparks")
_, L1_LOC = add_site(L1_U, L1_T, "Race House")
L1_SEND = "select site->>'address' from public.send_report(%s, %s, '{}'::jsonb)"
L1_RENAME = "update public.locations set address = %s where id = %s"


def l1_race(first_sql, first_params, second_sql, second_params):
    """The first in an open transaction, the second from another connection meanwhile; then the first commits."""
    c1 = psycopg.connect(DSN, autocommit=True)
    c2 = psycopg.connect(DSN, autocommit=True)
    out = {}

    def second():
        try:
            with c2.transaction():
                _as_user(c2, L1_U)
                c2.execute("set local lock_timeout = '10s'")
                cur = c2.execute(second_sql, second_params)
                out["second"] = cur.fetchall() if cur.description else "done"
        except psycopg.Error as e:
            out["second"] = f"{e.sqlstate}: {str(e).splitlines()[0]}"

    with c1.transaction():
        _as_user(c1, L1_U)
        cur = c1.execute(first_sql, first_params)
        out["first"] = cur.fetchall() if cur.description else "done"
        t = threading.Thread(target=second)
        t.start()
        t.join(1.5)
        out["waited"] = t.is_alive()
    t.join(15)
    c1.close()
    c2.close()
    return out


def l1_live(visit):
    return [a for (a,) in su("""select site->>'address' from public.report_deliveries
                                 where visit_id = %s order by sent_at""", [visit])]


# Send first: the rename waits, then sees the delivery and leaves the visit where it was.
L1_V = start_visit(L1_U, L1_T, L1_LOC, "vic_smoke_alarm", completed=True)
out = l1_race(L1_SEND, [L1_V, "landlord-a@race.test"], L1_RENAME, ["99 New Rd", L1_LOC])
check("E6c (L1): a rename while a report is being sent waits for the send", out["waited"], str(out))
check("E6c (L1): …then leaves the visit at the address the report went out with",
      out.get("second") == "done" and e6s_site(L1_V)["address"] == "Race House St", f"{out} {e6s_site(L1_V)}")
act(L1_U, E6S_SEND, [L1_V, "landlord-b@race.test"])
check("E6c (L1): …so a second report from that visit is for the same address: one address per visit",
      l1_live(L1_V) == ["Race House St", "Race House St"], str(l1_live(L1_V)))

# Rename first: the send waits, then goes out for the new address, and only that one.
_, L1_LOC2 = add_site(L1_U, L1_T, "Second Race House")
su_raw("delete from public.team_usage where team_id = %s", [L1_T])
L1_W = start_visit(L1_U, L1_T, L1_LOC2, "vic_smoke_alarm", completed=True)
out = l1_race(L1_RENAME, ["7 Fixed St", L1_LOC2], L1_SEND, [L1_W, "landlord-c@race.test"])
check("E6c (L1): a send while the site is being renamed waits for the rename", out["waited"], str(out))
check("E6c (L1): …then goes out for the corrected address",
      out.get("second") == [("7 Fixed St",)] and l1_live(L1_W) == ["7 Fixed St"], f"{out} {l1_live(L1_W)}")

# A visit's own work isn't held up by a send: rooms and photos lock the visit only for key share.
L1_C = psycopg.connect(DSN, autocommit=True)
L1_D = psycopg.connect(DSN, autocommit=True)
with L1_C.transaction():
    _as_user(L1_C, L1_U)
    L1_C.execute("select public.send_report(%s, %s, '{}'::jsonb)", [L1_W, "landlord-d@race.test"])
    try:
        with L1_D.transaction():
            _as_user(L1_D, L1_U)
            L1_D.execute("set local lock_timeout = '2s'")
            # What a row pointing at the visit takes. (Inserting one would also
            # wait on the team row, which a send has locked since 0011.)
            L1_D.execute("select 1 from public.visits where id = %s for key share", [L1_W])
        L1_OTHER = "not held up"
    except psycopg.Error as e:
        L1_OTHER = f"{e.sqlstate}: {str(e).splitlines()[0]}"
L1_C.close()
L1_D.close()
check("E6c (L1): a send's lock on the visit doesn't block the key share lock its own records take",
      L1_OTHER == "not held up", L1_OTHER)

# Both files re-run, keeping all of it.
run_file(NEW / "0015_billing.sql")
run_file(NEW / "0016_billing_notices.sql")
run_file(NEW / "0019_visit_site.sql")
run_file(NEW / "0023_paused_subscription.sql")
check("E6c: 0015, 0016 and 0019 re-run, still one apply_billing() and the lookup closed",
      verification("0015_billing.sql")["one_shape"] and verification("0019_visit_site.sql")["lookup_closed"])
_, r = e6c_bill(L2_T, 30, sub="sub_l2", customer="cus_l2", status="active", seats=2)
check("E6c: …and an ended subscription still stays ended", r["outcome"] == "older", str(r))

# ── E6e: seats and observers (0020) ─────────────────────────────────────────
print("\n— Step E6e: a seat to do field work; observers read only")
v = verification("0020_observers.sql")
check("E6e: without pg_cron, 0020 still applies, and says the hourly fit isn't scheduled", v["scheduled"] is False, str(v))
su("""create schema cron;
      create table cron.job (
        jobid    bigserial primary key,
        jobname  text unique,
        schedule text not null,
        command  text not null,
        active   boolean not null default true,
        username text not null default current_user);
      create function cron.schedule(job_name text, schedule text, command text) returns bigint
      language sql as $$
        insert into cron.job (jobname, schedule, command) values (job_name, schedule, command)
        on conflict (jobname) do update set schedule = excluded.schedule, command = excluded.command
        returning jobid
      $$;""")
run_file(NEW / "0020_observers.sql")   # after the re-runs above, and now with the stand-in cron
check("E6e: with Cron, fitting seats runs hourly, after the billing notices",
      su("select schedule, command from cron.job where jobname = 'pemcora-fit-seats'") == [("37 * * * *", "select public.fit_all_seats()")])
su("drop schema cron cascade")
v = verification("0020_observers.sql")
v["scheduled"] = True   # checked just above, with the stand-in
check("E6e: 0020's check: everyone seated, writes and files need a seat, members can't seat themselves, invitations say which, tokens hidden, scheduled",
      v["everyone_seated"] and v["writes_need_a_seat"] and v["files_need_a_seat"] and v["members_cannot_seat_themselves"]
      and v["invites_say_seat"] and v["tokens_hidden"] and v["scheduled"] and v["enforced"] is True, str(v))
check("E6e: every member who was there keeps a seat (the legacy team's two)",
      su("select bool_and(has_seat) from public.team_members where team_id = %s", [T0])[0][0] is True)


def seat_of(team, uid):
    rows = su("select has_seat from public.team_members where team_id = %s and user_id = %s", [team, uid])
    return rows[0][0] if rows else None


def worker(uid, team):
    return one(uid, "select public.is_team_worker(%s)", [team])


# A Pro team with two seats: the owner, a member with a seat, and an observer.
WO = user("e6e-owner@observers.test")
WT, WT_CODE = act(WO, "select id, invite_code from public.create_organisation('Seated Sparks', 'provider', 'vic_rental')")[0]
su("update public.subscriptions set plan = 'pro', seats = 2 where team_id = %s", [WT])
WM = user("e6e-member@observers.test")
one(WM, "select public.join_team(%s)", [WT_CODE])
tok_wb = one(WO, "select token from public.create_invite(%s, 'e6e-watcher@observers.test', 'Wat Cher', false)", [WT])
check("E6e: on Pro, an observer can be invited when the seats are full", tok_wb is not None)
WB = user("e6e-watcher@observers.test")
res = one(WB, "select public.accept_invite(%s)", [tok_wb])
check("E6e: …and joins without a seat, as invited", res.get("status") == "joined" and res.get("seat") is False
      and seat_of(WT, WB) is False and seat_of(WT, WM) is True, json.dumps(res))
check("E6e: …with no notice: nobody missed out",
      su("select count(*) from public.team_notices where team_id = %s and kind = 'joined_as_observer'", [WT])[0][0] == 0)
refused("E6e: a seat invitation to a full team is still refused (invite them as an observer)", WO,
        "select public.create_invite(%s, 'e6e-more@observers.test')", [WT], sqlstate="PT402")
check("E6e: my_seat says who's who",
      one(WB, "select public.my_seat(%s)", [WT]) == {"member": True, "has_seat": False, "worker": False}
      and one(WM, "select public.my_seat(%s)", [WT]) == {"member": True, "has_seat": True, "worker": True})
ent_wb = one(WB, "select public.team_entitlements(%s)", [WT])
ent_wm = one(WM, "select public.team_entitlements(%s)", [WT])
check("E6f: the plan the app reads says who may work: the observer can't, the member can",
      ent_wb["worker"] is False and ent_wb["has_seat"] is False and ent_wm["worker"] is True and ent_wm["has_seat"] is True,
      json.dumps({k: ent_wb.get(k) for k in ("worker", "has_seat")}))
check("E6f: …how many hold seats, beside how many are in the team", ent_wb["seats_held"] == 2 and ent_wb["seats_used"] == 3,
      json.dumps({k: ent_wb.get(k) for k in ("seats_held", "seats_used")}))
check("E6f: …and when a pause ends Pro (none here)", "paused_until" in ent_wb and ent_wb["paused_until"] is None)
check("E6f: …and so does the accounts overview of every team the caller runs",
      {str(u): s for (u, t, s) in act(WO, "select user_id, team_id, has_seat from public.all_members_overview()") if str(t) == str(WT)}
      == {str(WO): True, str(WM): True, str(WB): False})
check("E6f: …and shows a plain member nothing of the team",
      act(WM, "select count(*) from public.all_members_overview()")[0][0] == 0)
check("E6e: the members list says who holds a seat",
      {str(u): s for (u, s) in act(WO, "select user_id, has_seat from public.team_members_list(%s)", [WT])}
      == {str(WO): True, str(WM): True, str(WB): False})

WC, WL = add_site(WM, WT, "Watched House")
WV = start_visit(WM, WT, WL, "vic_smoke_alarm", completed=True)
check("E6e: a member with a seat does field work", WV is not None)
check("E6e: the observer reads the team's clients, sites and visits",
      act(WB, "select count(*) from public.clients where team_id = %s", [WT])[0][0] == 1
      and act(WB, "select count(*) from public.locations where team_id = %s", [WT])[0][0] == 1
      and act(WB, "select count(*) from public.visits where team_id = %s", [WT])[0][0] == 1)
refused("E6e: the observer can't add a client, and is told why", WB,
        "insert into public.clients (team_id, name) values (%s, 'Nope')", [WT], sqlstate="PT403", contains="observer")
refused("E6e: …or start a visit", WB,
        "insert into public.visits (team_id, location_id, kind) values (%s, %s, 'vic_smoke_alarm')", [WT, WL], sqlstate="PT403")
refused("E6e: …or record an export", WB,
        "insert into public.visit_exports (team_id, visit_id, revision, filename) values (%s, %s, 1, 'x.pdf')", [WT, WV],
        sqlstate="PT403")


def rls_alone(uid, table, sql, params):
    """The write with that table's seat trigger set aside: what the policies alone do. Rolled back."""
    try:
        with db.transaction():
            db.execute(f"alter table public.{table} disable trigger {table}_gate_worker")
            db.execute("select set_config('request.jwt.claim.sub', %s, true)", [str(uid)])
            db.execute("set local role authenticated")
            db.execute(sql, params)
            raise psycopg.errors.RaiseException("allowed")   # roll back whatever happened
    except psycopg.Error as e:
        return e.sqlstate, str(e).splitlines()[0]


for tbl, sql, params in (
    ("clients", "insert into public.clients (team_id, name) values (%s, 'Nope')", [WT]),
    ("visits", "insert into public.visits (team_id, location_id, kind) values (%s, %s, 'vic_smoke_alarm')", [WT, WL]),
    ("visit_exports", "insert into public.visit_exports (team_id, visit_id, revision, filename) values (%s, %s, 1, 'x.pdf')", [WT, WV]),
):
    got = rls_alone(WB, tbl, sql, params)
    check(f"E6e: …and with the trigger set aside, the {tbl} policy alone refuses it (two locks)",
          got[0] == "42501" and "row-level security" in got[1], str(got))
act(WB, "update public.locations set address = 'Changed St' where id = %s", [WL])
act(WB, "update public.visits set technician = 'Obs' where id = %s", [WV])
act(WB, "delete from public.clients where id = %s", [WC])
check("E6e: …and changing or deleting anything changes nothing",
      su("select address from public.locations where id = %s", [WL])[0][0] == "Watched House St"
      and su("select technician from public.visits where id = %s", [WV])[0][0] != "Obs"
      and su("select count(*) from public.clients where id = %s", [WC])[0][0] == 1)
refused("E6e: the observer can't upload a photo to the team's folder", WB,
        "insert into storage.objects (bucket_id, name) values ('evidence', %s)", [f"{WT}/photo.jpg"], sqlstate="42501")
act(WM, "insert into storage.objects (bucket_id, name) values ('evidence', %s)", [f"{WT}/photo.jpg"])
check("E6e: …though a member with a seat can (on Pro)",
      su("select count(*) from storage.objects where name = %s", [f"{WT}/photo.jpg"])[0][0] == 1)
refused("E6e: …nor a report PDF", WB,
        "insert into storage.objects (bucket_id, name) values ('reports', %s)", [f"{WT}/r.pdf"], sqlstate="42501")
act(WB, "delete from storage.objects where name = %s", [f"{WT}/photo.jpg"])
check("E6e: …nor delete one", su("select count(*) from storage.objects where name = %s", [f"{WT}/photo.jpg"])[0][0] == 1)

# The functions that write as their owner: the trigger is the lock there.
refused("E6e: the observer can't send a report (send_report runs as its owner; the trigger stops it)", WB,
        "select public.send_report(%s, 'landlord@observers.test', '{}'::jsonb)", [WV], sqlstate="PT403", contains="observer")
WD = act(WM, "select id, token from public.send_report(%s, 'landlord@observers.test', '{}'::jsonb)", [WV])[0]
refused("E6e: …or resend one", WB, "select public.resend_report(%s)", [WD[0]], sqlstate="PT403")
refused("E6e: …or withdraw one", WB, "select public.revoke_report(%s)", [WD[1]] if False else [WD[0]], sqlstate="PT403")
check("E6e: …while the observer can still open the report's link (that only marks it opened)",
      act(WB, "select count(*) from public.report_preview(%s)", [WD[1]])[0][0] == 1)
refused("E6e: …and nobody signed in can make themselves a seat", WB,
        "update public.team_members set has_seat = true where team_id = %s and user_id = %s", [WT, WB], sqlstate="42501")

# Join by code when every seat is taken: an observer, with a notice naming them.
WJ = user("e6e-joiner@observers.test")
res = one(WJ, "select public.join_team(%s)", [WT_CODE])
note = su("""select payload from public.team_notices where team_id = %s and kind = 'joined_as_observer'
              order by created_at desc limit 1""", [WT])
check("E6e: joining a full Pro team by code: in, as an observer, and the owners and admins are told who",
      res.get("status") == "joined" and res.get("seat") is False and seat_of(WT, WJ) is False
      and note and note[0][0]["email"] == "e6e-joiner@observers.test", f"{res} {note}")


def joined_notices(team, uid):
    return su("""select count(*) from public.team_notices
                  where team_id = %s and kind = 'joined_as_observer' and payload ->> 'user_id' = %s""",
              [team, str(uid)])[0][0]


# E6j (R3 of the E6i re-check): leaving and joining again doesn't email the owners again.
for _ in range(3):
    act(WJ, "delete from public.team_members where team_id = %s and user_id = %s", [WT, WJ])
    one(WJ, "select public.join_team(%s)", [WT_CODE])
check("E6j (R3): leaving and joining again the same day: still one notice for that person",
      joined_notices(WT, WJ) == 1 and seat_of(WT, WJ) is False, str(joined_notices(WT, WJ)))
WJ2 = user("e6j-another@observers.test")
one(WJ2, "select public.join_team(%s)", [WT_CODE])
act(WJ2, "delete from public.team_members where team_id = %s and user_id = %s", [WT, WJ2])
check("E6j (R3): …while someone else joining is told of", joined_notices(WT, WJ2) == 1)

# E6j (R4): a check's reminder token is the client's link, not the team's to read.
refused("E6j (R4): an observer can't read a check's reminder token (it works the email's link signed out)", WB,
        "select reminder_token from public.compliance_items where team_id = %s", [WT], sqlstate="42501")
refused("E6j (R4): …nor can a member with a seat", WM,
        "select reminder_token from public.compliance_items where team_id = %s", [WT], sqlstate="42501")
check("E6j (R4): …while the rest of the check reads as before",
      act(WB, "select count(*) from public.compliance_items where team_id = %s and next_due_on is not null", [WT])[0][0] == 1)
check("E6j (R4): …and so does the due list",
      act(WM, "select count(*) from public.due_list(%s, 400, 3)", [WT])[0][0] >= 1)

# The owner gives and takes seats.
refused("E6e: giving a seat when every seat is taken is refused", WO,
        "select public.set_member_seat(%s, %s, true)", [WT, WB], sqlstate="PT402")
refused("E6e: …and only the owner gives seats, not a member", WM,
        "select public.set_member_seat(%s, %s, true)", [WT, WB], contains="owner")
one(WO, "select public.set_member_seat(%s, %s, false)", [WT, WM])
check("E6e: the owner takes a seat away: that member now reads only",
      seat_of(WT, WM) is False and worker(WM, WT) is False)
refused("E6e: …and can't start a visit", WM,
        "insert into public.visits (team_id, location_id, kind) values (%s, %s, 'vic_smoke_alarm')", [WT, WL], sqlstate="PT403")
one(WO, "select public.set_member_seat(%s, %s, true)", [WT, WB])
check("E6e: …and gives it to the observer, who can now work", seat_of(WT, WB) is True and worker(WB, WT) is True)
refused("E6e: …but not to someone outside the team", WO,
        "select public.set_member_seat(%s, %s, true)", [WT, uuid.uuid4()], contains="isn't in this team")

# Seats lowered in Stripe: the most recently seated become observers at once.
su("update public.subscriptions set seats = 3 where team_id = %s", [WT])
one(WO, "select public.set_member_seat(%s, %s, true)", [WT, WM])   # owner, WB, WM: 3 of 3
n_before = su("select count(*) from public.team_notices where team_id = %s and kind = 'seats_reduced'", [WT])[0][0]
su("update public.subscriptions set seats = 1 where team_id = %s", [WT])
check("E6e: seats lowered to 1: the owner keeps the seat, the others become observers",
      seat_of(WT, WO) is True and seat_of(WT, WB) is False and seat_of(WT, WM) is False)
note = su("""select payload from public.team_notices where team_id = %s and kind = 'seats_reduced'
              order by created_at desc limit 1""", [WT])[0][0]
check("E6e: …and the owners and admins are told who, and how many seats there are",
      note["seats"] == 1 and sorted(note["observers"]) == sorted(["e6e-member@observers.test", "e6e-watcher@observers.test"])
      and su("select count(*) from public.team_notices where team_id = %s and kind = 'seats_reduced'", [WT])[0][0] == n_before + 1,
      str(note))
# Before the flags are made to match, the order holds anyway.
su("update public.subscriptions set seats = 3 where team_id = %s", [WT])
for u in (WB, WM):
    one(WO, "select public.set_member_seat(%s, %s, true)", [WT, u])
su_raw("update public.subscriptions set seats = 2 where team_id = %s", [WT])   # triggers off: nothing fitted yet
check("E6e: seats lowered with nothing fitted yet: the latest seated already can't work, the others can",
      worker(WO, WT) is True and worker(WB, WT) is True and worker(WM, WT) is False
      and seat_of(WT, WM) is True)
check("E6e: the hourly fit then makes the flag match, and only for that one",
      su("select public.fit_all_seats()")[0][0] >= 1 and seat_of(WT, WM) is False and seat_of(WT, WB) is True)
refused("E6e: nobody signed in can run the fitting", WO, "select public.fit_team_seats(%s)", [WT], sqlstate="42501")
refused("E6e: …or the hourly one", WO, "select public.fit_all_seats()", sqlstate="42501")

# Pro ending leaves Free's one seat: the owner's.
su("update public.subscriptions set plan = 'free' where team_id = %s", [WT])
check("E6e: dropped to Free: the owner holds the one seat; everyone stays, as observers",
      seat_of(WT, WO) is True and seat_of(WT, WB) is False
      and su("select count(*) from public.team_members where team_id = %s", [WT])[0][0] == 4)
refused("E6e: a Free team can't invite an observer", WO,
        "select public.create_invite(%s, 'e6e-free@observers.test', '', false)", [WT], sqlstate="PT402", contains="Pro")
# D13: a Free team's one seat is the owner's, and the owner can give it away.
one(WO, "select public.set_member_seat(%s, %s, false)", [WT, WO])
one(WO, "select public.set_member_seat(%s, %s, true)", [WT, WB])
check("E6e (D13): the owner gives the Free seat to a member, who now works; the owner still runs the team",
      worker(WB, WT) is True and worker(WO, WT) is False and one(WO, "select public.is_team_admin(%s)", [WT]) is True)
refused("E6e (D13): …and there's still only one", WO, "select public.set_member_seat(%s, %s, true)", [WT, WM], sqlstate="PT402")

# With the limits off, nothing changes for teams as they are, but a seat taken away still holds.
su("update public.app_settings set enforce_limits = false")
check("E6e: limits off: everyone holding a seat works, whatever the plan", worker(WB, WT) is True)
check("E6e: …an observer still reads only", worker(WM, WT) is False)
su("update public.app_settings set enforce_limits = true")

# A team whose owner holds no seat can still be deleted by its owner (a cascade isn't field work).
HO = user("e6e-delete@observers.test")
HT = one(HO, "select id from public.create_organisation('Gone Sparks', 'provider', 'vic_rental')")
add_site(HO, HT, "Gone House")
one(HO, "select public.set_member_seat(%s, %s, false)", [HT, HO])
act(HO, "delete from public.teams where id = %s", [HT])
check("E6e: an owner without a seat can still delete the team, with its sites",
      su("select count(*) from public.teams where id = %s", [HT])[0][0] == 0)

# Someone outside the team isn't touched by its seats: a landlord saving a report.
check("E6e: the trigger asks only the team's own members (a signed-out reader opens the link)",
      act(None, "select count(*) from public.report_preview(%s)", [WD[1]])[0][0] == 1)

# 0020 re-runs: seats as they are, not handed back.
run_file(NEW / "0020_observers.sql")
check("E6e: 0020 re-runs: nobody's seat handed back or taken",
      seat_of(WT, WB) is True and seat_of(WT, WM) is False and seat_of(WT, WO) is False
      and verification("0020_observers.sql")["writes_need_a_seat"])
su("grant update on table public.team_members to authenticated")
run_file(NEW / "0020_observers.sql")
refused("E6e: …and re-run with update granted back, members still can't seat themselves", WM,
        "update public.team_members set has_seat = true where team_id = %s and user_id = %s", [WT, WM], sqlstate="42501")

# Someone invited as an observer who signs up from the link: an observer, even with seats free.
W2 = one(WO, "select id from public.create_organisation_for_pro('Second Sparks', 'provider', 'vic_rental', '', null, '{}')")   # a second electrical team (D11)
su("update public.subscriptions set plan = 'pro', seats = 5 where team_id = %s", [W2])
tok_obs = one(WO, "select token from public.create_invite(%s, 'e6e-signup@observers.test', '', false)", [W2])
WS = user("e6e-signup@observers.test", invite_token=tok_obs)
check("E6e: signing up from an observer invitation: in the team without a seat, though seats are free",
      seat_of(W2, WS) is False)

# Moved to another team: they go for a seat there, as anyone joining does.
act(WO, "select public.move_member(%s, %s, %s)", [WM, WT, W2])
check("E6e: an observer moved into a team with seats free arrives with a seat", seat_of(W2, WM) is True)
refused("E6e: …and moved into a full Free team, refused", WO,
        "select public.move_member(%s, %s, %s)", [WM, W2, WT], sqlstate="PT402")
check("E6e: …staying where they were", seat_of(W2, WM) is True and seat_of(WT, WM) is None)

# ── E6g: one Free team per person per trade (D11), and Custom List on Pro (0021) ──
print("\n— Step E6g: one Free team per trade; Custom List on Pro")
# The re-runs above (0015, 0018, 0020) put their own versions back, as re-running
# them on the live project would; 0021 says to run it again after, so that's first.
run_file(NEW / "0021_free_teams_and_custom_list.sql")
v = verification("0021_free_teams_and_custom_list.sql")
check("E6g: 0021's check: trades set, since-when kept, a second Free team has none, counted per person, Custom List on Pro",
      v["trades_set"] and v["free_since_kept"] and v["owner_since_kept"] and v["second_free_team_has_none"]
      and v["counted_per_person"] and v["custom_list_on_pro"] and v["enforced"] is True, str(v))
check("E6g: the trades: AV, and the three electrical packs together; core has none",
      dict(su("select id, trade from public.packs order by id")) ==
      {"av": "av", "core": None, "electrical_general": "electrical", "qld_electrical": "electrical", "vic_rental": "electrical"})
# E6j (S1 of the E6i re-check): a state pack added later (G2) can't be left without a trade.
try:
    su("insert into public.packs (id, label) values ('test_state', 'A state pack added later')")
    su("delete from public.packs where id = 'test_state'")
    check("E6j (S1): a pack added without a trade is refused", False, "it was added")
except psycopg.Error as e:
    check("E6j (S1): a pack added without a trade is refused", e.sqlstate == "23514", f"{e.sqlstate}: {str(e).splitlines()[0]}")
su("insert into public.packs (id, label, trade) values ('test_state', 'A state pack added later', 'electrical')")
check("E6j (S1): …and taken with one", su("select trade from public.packs where id = 'test_state'") == [("electrical",)])
su("delete from public.packs where id = 'test_state'")


def g_ent(uid, team):
    return one(uid, "select public.team_entitlements(%s)", [team])


def g_pro(team, seats=2):
    su("update public.subscriptions set plan = 'pro', status = 'active', seats = %s, cancel_at = null where team_id = %s", [seats, team])


def g_free(team):
    su("update public.subscriptions set plan = 'free', status = 'canceled' where team_id = %s", [team])


G1 = user("e6g-one@trades.test")
GA = one(G1, "select id from public.create_organisation('G AV', 'provider', 'av')")
check("E6g: a person's first Free AV team: the free inspection", g_ent(G1, GA)["visit_limit"] == 1 and g_ent(G1, GA)["free_elsewhere"] is False)
refused("E6g: a second Free AV team is refused, offering an upgrade", G1,
        "select public.create_organisation('G AV Two', 'provider', 'av')", sqlstate="PT402", contains="already have a Free AV team")
try:
    act(G1, "select public.create_organisation('G AV Two', 'provider', 'av', '', null, '{}')")
    check("E6g: …by the sign-up screen's call too, with its own hint", False, "it was allowed")
except psycopg.Error as e:
    check("E6g: …by the sign-up screen's call too, with its own hint", e.sqlstate == "PT402" and e.diag.message_hint == "one_free_team",
          f"{e.sqlstate} {e.diag.message_hint}")
GE = one(G1, "select id from public.create_organisation('G Sparks', 'provider', 'vic_rental')")
check("E6g: a Free electrical team beside it is fine: another trade", GE is not None and g_ent(G1, GE)["visit_limit"] == 1)
refused("E6g: …but a second electrical one isn't, whichever state's pack", G1,
        "select public.create_organisation('G Qld', 'provider', 'qld_electrical')", sqlstate="PT402", contains="electrical")
GL = one(G1, "select id from public.create_organisation('G Rentals', 'landlord')")
GL2 = one(G1, "select id from public.create_organisation('G Rentals Two', 'agency')")
check("E6g (D15): landlord and agency accounts aren't counted", GL is not None and GL2 is not None)

# Made for Pro: there, but no free inspection until it is.
GA2 = one(G1, "select id from public.create_organisation_for_pro('G AV Two', 'provider', 'av', '', null, '{}')")
check("E6g: made to be paid for, a second Free AV team exists", GA2 is not None)
check("E6g: …with no free inspection, and the app is told why",
      g_ent(G1, GA2)["visit_limit"] == 0 and g_ent(G1, GA2)["free_elsewhere"] is True, json.dumps({k: g_ent(G1, GA2)[k] for k in ("visit_limit", "free_elsewhere")}))
check("E6g: …while the first keeps its own", g_ent(G1, GA)["visit_limit"] == 1 and g_ent(G1, GA)["free_elsewhere"] is False)
_, GA2_L = add_site(G1, GA2, "G Two House")
refused("E6g: …so a visit there is refused, saying why", G1,
        "insert into public.visits (team_id, location_id, kind) values (%s, %s, 'maintenance')", [GA2, GA2_L],
        sqlstate="PT402", contains="Another Free team you own")
refused("E6g: the flag that lets it be made doesn't outlast its call", G1,
        "select public.create_organisation('G AV Three', 'provider', 'av')", sqlstate="PT402")
g_pro(GA2)
start_visit(G1, GA2, GA2_L, "maintenance")
check("E6g: once it's Pro it works, and the first keeps its inspection",
      su("select count(*) from public.visits where team_id = %s", [GA2])[0][0] == 1 and g_ent(G1, GA)["visit_limit"] == 1)

# Dropping to Free: the team that was Free first keeps the inspection.
g_free(GA2)
check("E6g: dropped back to Free beside an older Free AV team: none for it", g_ent(G1, GA2)["visit_limit"] == 0)
g_pro(GA2)
su_raw("update public.subscriptions set cancel_at = now() - interval '1 hour' where team_id = %s", [GA2])
check("E6g: …and the same when Pro ends by the clock, with no change to the plan row",
      g_ent(G1, GA2)["is_pro"] is False and g_ent(G1, GA2)["visit_limit"] == 0)
G2 = user("e6g-two@trades.test")
GP = one(G2, "select id from public.create_organisation('G Paying', 'provider', 'av')")
g_pro(GP)
GF = one(G2, "select id from public.create_organisation('G Free', 'provider', 'av')")
check("E6g: on Pro, a team doesn't stop its owner making a Free one in its trade", GF is not None)
g_free(GP)
check("E6g: the paying one then drops to Free: the one that was Free first keeps the inspection",
      g_ent(G2, GF)["visit_limit"] == 1 and g_ent(G2, GP)["visit_limit"] == 0)

G5 = user("e6g-five@trades.test")
GQ = one(G5, "select id from public.create_organisation('G Lapsed', 'provider', 'av')")
g_pro(GQ)
su_raw("update public.subscriptions set cancel_at = now() - interval '1 hour' where team_id = %s", [GQ])   # Pro ended an hour ago…
GR = one(G5, "select id from public.create_organisation_for_pro('G Newer', 'provider', 'av', '', null, '{}')")   # …before this was made
check("E6g: Pro that ended by the clock counts from when it ended: that team was Free first and keeps the inspection",
      g_ent(G5, GQ)["visit_limit"] == 1 and g_ent(G5, GR)["visit_limit"] == 0,
      json.dumps({"lapsed": g_ent(G5, GQ)["visit_limit"], "newer": g_ent(G5, GR)["visit_limit"]}))

# D14: a Free team handed over to someone who already owns one in that trade.
G3 = user("e6g-three@trades.test")
G4 = user("e6g-four@trades.test")
GX, GX_CODE = act(G3, "select id, invite_code from public.create_organisation('G Handed', 'provider', 'av')")[0]
g_pro(GX)
one(G4, "select public.join_team(%s)", [GX_CODE])
g_free(GX)   # Free first…
GY = one(G4, "select id from public.create_organisation('G Own', 'provider', 'av')")   # …then G4's own…
act(G3, "select public.transfer_ownership(%s, %s)", [GX, G4])   # …then G4 is handed the older one
check("E6g (D14): handed a Free team when you already own one in that trade: none for the handed one, though it was Free first",
      g_ent(G4, GX)["visit_limit"] == 0 and g_ent(G4, GY)["visit_limit"] == 1,
      json.dumps({"handed": g_ent(G4, GX)["visit_limit"], "own": g_ent(G4, GY)["visit_limit"]}))

# A starter swap into a trade already held.
refused("E6g: a Free team can't swap its starter into a trade its owner has a Free team in", G1,
        "select public.choose_starter_pack(%s, 'av')", [GE], sqlstate="PT402", contains="already have a Free AV team")
act(G1, "select public.choose_starter_pack(%s, 'qld_electrical')", [GE])
check("E6g: …but within its own trade it can", su("select pack_id from public.team_packs where team_id = %s and source = 'starter'", [GE]) == [("qld_electrical",)])

# With the limits off, nothing is refused.
su("update public.app_settings set enforce_limits = false")
GO = one(G1, "select id from public.create_organisation('G AV Off', 'provider', 'av')")
check("E6g: limits off: a second Free team in a trade is made as before", GO is not None)
su("update public.app_settings set enforce_limits = true")

# Custom List on Pro.
_, GA_L = add_site(G1, GA, "G Custom House")
refused("E6g: a Free team can't start a Custom List", G1,
        "insert into public.visits (team_id, location_id, kind) values (%s, %s, 'custom')", [GA, GA_L],
        sqlstate="PT402", contains="Custom lists come with Pro")
check("E6g: …and the refusal used nothing", (g_ent(G1, GA)["visits_used"] or 0) == 0, str(g_ent(G1, GA)["visits_used"]))
g_pro(GA)
GCV = start_visit(G1, GA, GA_L, "custom")
check("E6g: on Pro it can", GCV is not None)
g_free(GA)
act(G1, "update public.visits set completed_at = now() where id = %s", [GCV])
check("E6g: a Custom List started on Pro can still be finished after dropping to Free",
      su("select completed_at is not null from public.visits where id = %s", [GCV])[0][0])
check("E6g: …and stays readable", act(G1, "select count(*) from public.visits where id = %s", [GCV])[0][0] == 1)
su("update public.app_settings set enforce_limits = false")
start_visit(G1, GA, GA_L, "custom")
check("E6g: limits off: a Free team starts a Custom List as before",
      su("select count(*) from public.visits where team_id = %s and kind = 'custom'", [GA])[0][0] == 2)
su("update public.app_settings set enforce_limits = true")

# Free again, then a newer team: the one Free again first keeps it (free_since
# moves when the plan does, and isn't left for "now" to stand in for).
G6 = user("e6g-six@trades.test")
GS = one(G6, "select id from public.create_organisation('G Back', 'provider', 'av')")
g_pro(GS)
g_free(GS)
GT = one(G6, "select id from public.create_organisation_for_pro('G Later', 'provider', 'av', '', null, '{}')")
check("E6g: Free again before a newer team was made: the one Free again keeps the inspection",
      g_ent(G6, GS)["visit_limit"] == 1 and g_ent(G6, GT)["visit_limit"] == 0,
      json.dumps({"back": g_ent(G6, GS)["visit_limit"], "later": g_ent(G6, GT)["visit_limit"]}))

# A swap within a trade is fine even beside another Free team in it.
GE2 = one(G1, "select id from public.create_organisation_for_pro('G Sparks Two', 'provider', 'vic_rental', '', null, '{}')")
act(G1, "select public.choose_starter_pack(%s, 'electrical_general')", [GE2])
check("E6g: a swap within its trade is fine, though its owner has another Free electrical team",
      su("select pack_id from public.team_packs where team_id = %s and source = 'starter'", [GE2]) == [("electrical_general",)])

# 0021's own copy of the visit gate keeps E6c's rule: an add-on needs Pro.
su("insert into public.team_packs (team_id, pack_id, source) values (%s, 'qld_electrical', 'addon') on conflict do nothing", [GA])
refused("E6g: …and 0021's visit gate still refuses an add-on's visit once Pro has lapsed (E6c)", G1,
        "insert into public.visits (team_id, location_id, kind) values (%s, %s, 'qld_smoke_alarm')", [GA, GA_L],
        sqlstate="PT402", contains="does not have")
su("delete from public.team_packs where team_id = %s and pack_id = 'qld_electrical'", [GA])

for fn, args in (("free_elsewhere(%s)", [GA]), ("team_trade(%s)", [GA]), ("free_and_owned_since(%s)", [GA])):
    refused(f"E6g: {fn.split('(')[0]}() isn't callable by anyone signed in", G1, f"select public.{fn}", args, sqlstate="42501")

# ── E6j: the free inspection is counted on the person too (R1, R2 of the E6i re-check) ──


def owner_count(uid, trade):
    rows = su("""select visits_started from public.owner_usage
                  where user_id = %s and trade = %s and period = date_trunc('month', public.local_day(now()))::date""",
              [uid, trade])
    return rows[0][0] if rows else 0


VISIT_SQL = "insert into public.visits (team_id, location_id, kind) values (%s, %s, %s)"


def can_start(uid, team, loc, kind):
    """Whether a visit starts, as a check rather than an error, so a break shows as a FAIL."""
    try:
        act(uid, VISIT_SQL, [team, loc, kind])
        return True
    except psycopg.Error:
        return False

# R1: the Free team deleted and made again.
J1 = user("e6j-one@trades.test")
JA = one(J1, "select id from public.create_organisation('J Sparks', 'provider', 'vic_rental')")
_, JA_L = add_site(J1, JA, "J One House")
start_visit(J1, JA, JA_L, "vic_smoke_alarm")
check("E6j: a Free team's inspection is counted on its owner too", owner_count(J1, "electrical") == 1)
_, JA_L2 = add_site(J1, JA, "J Two House")
refused("E6j (R1): the team's free inspection is used", J1, VISIT_SQL, [JA, JA_L2, "vic_smoke_alarm"], sqlstate="PT402")
act(J1, "delete from public.teams where id = %s", [JA])
JB = one(J1, "select id from public.create_organisation('J Sparks Again', 'provider', 'vic_rental')")
check("E6j (R1): its owner deletes it and makes another Free electrical team (they own none now)", JB is not None)
check("E6j (R1): …which says this month's free inspection is used",
      g_ent(J1, JB)["visit_limit"] == 1 and g_ent(J1, JB)["visits_used"] == 1,
      json.dumps({k: g_ent(J1, JB)[k] for k in ("visit_limit", "visits_used")}))
_, JB_L = add_site(J1, JB, "J Three House")
refused("E6j (R1): …and refuses a visit, saying it went in another team", J1, VISIT_SQL, [JB, JB_L, "vic_smoke_alarm"],
        sqlstate="PT402", contains="used in another team")
check("E6j (R1): …and the refusal used nothing", owner_count(J1, "electrical") == 1 and usage(JB)[1] == 0,
      str(usage(JB)))
JAV = one(J1, "select id from public.create_organisation('J AV', 'provider', 'av')")
_, JAV_L = add_site(J1, JAV, "J AV House")
check("E6j: …while the person's other trade has its own", can_start(J1, JAV, JAV_L, "maintenance")
      and owner_count(J1, "av") == 1)

# R2: the used team handed to another account.
J2 = user("e6j-two@trades.test")
J2H = user("e6j-helper@trades.test")
KA, KA_CODE = act(J2, "select id, invite_code from public.create_organisation('K AV', 'provider', 'av')")[0]
KB = one(J2, "select id from public.create_organisation_for_pro('K AV Two', 'provider', 'av', '', null, '{}')")
_, KA_L = add_site(J2, KA, "K One House")
start_visit(J2, KA, KA_L, "maintenance")
one(J2, "select public.set_member_seat(%s, %s, false)", [KA, J2])
one(J2H, "select public.join_team(%s)", [KA_CODE])
act(J2, "select public.transfer_ownership(%s, %s)", [KA, J2H])
check("E6j (R2): the used team handed to another account: the owner's other Free AV team is the one now",
      g_ent(J2, KB)["free_elsewhere"] is False and g_ent(J2, KB)["visit_limit"] == 1)
check("E6j (R2): …but its owner's free inspection this month is used", g_ent(J2, KB)["visits_used"] == 1)
_, KB_L = add_site(J2, KB, "K Two House")
refused("E6j (R2): …so a visit there is refused", J2, VISIT_SQL, [KB, KB_L, "maintenance"], sqlstate="PT402")
_, KA_L2 = add_site(J2H, KA, "K Three House")
refused("E6j (R2): …and the new owner can't use the handed team again this month (its own count)", J2H,
        VISIT_SQL, [KA, KA_L2, "maintenance"], sqlstate="PT402")
check("E6j (R2): …nor has the new owner's own count moved", owner_count(J2H, "av") == 0)

# Pro's visits aren't free ones, and a team's own allowance still sets the number.
J3 = user("e6j-three@trades.test")
KP = one(J3, "select id from public.create_organisation('K Paid', 'provider', 'av')")
g_pro(KP)
_, KP_L = add_site(J3, KP, "K Paid House")
start_visit(J3, KP, KP_L, "maintenance")
check("E6j: a Pro team's visits aren't counted on its owner", owner_count(J3, "av") == 0)
KF = one(J3, "select id from public.create_organisation('K Free', 'provider', 'av')")
_, KF_L = add_site(J3, KF, "K Free House")
check("E6j: …so the owner's Free team beside it has its inspection", can_start(J3, KF, KF_L, "maintenance"))
su("update public.subscriptions set monthly_visit_limit = 2 where team_id = %s", [KF])
_, KF_L2 = add_site(J3, KF, "K Free Two")
check("E6j: a team given more free inspections (a launch offer) has them", can_start(J3, KF, KF_L2, "maintenance")
      and owner_count(J3, "av") == 2)
_, KF_L3 = add_site(J3, KF, "K Free Three")
refused("E6j: …and no more", J3, VISIT_SQL, [KF, KF_L3, "maintenance"], sqlstate="PT402")

# With the limits off, counted and never refused.
su("update public.app_settings set enforce_limits = false")
_, JB_L2 = add_site(J1, JB, "J Four House")
check("E6j: limits off: counted on the person as on the team, and nothing refused",
      can_start(J1, JB, JB_L2, "vic_smoke_alarm") and owner_count(J1, "electrical") == 2)
su("update public.app_settings set enforce_limits = true")
refused("E6j: nobody signed in can read the person's count", J1, "select * from public.owner_usage", sqlstate="42501")
refused("E6j: …or write it", J1,
        "insert into public.owner_usage (user_id, trade, period) values (%s, 'av', date_trunc('month', now())::date)", [J1],
        sqlstate="42501")

# E6j (S2): how often checks are due is a setting, and stays with the role.
SO = user("e6j-s2-owner@intervals.test")
ST, ST_CODE = act(SO, "select id, invite_code from public.create_organisation('S2 AV', 'provider', 'av')")[0]
g_pro(ST, seats=1)
SA = user("e6j-s2-admin@intervals.test")
one(SA, "select public.join_team(%s)", [ST_CODE])   # every seat taken: an observer
act(SO, "select public.set_member_role(%s, %s, 'admin')", [ST, SA])
SM = user("e6j-s2-member@intervals.test")
one(SM, "select public.join_team(%s)", [ST_CODE])   # an observer too, and a plain member
SC, SL = add_site(SO, ST, "S2 House")


def s2_interval():
    return su("select interval_months from public.compliance_items where team_id = %s and obligation = 'maintenance'", [ST])


act(SO, "select public.set_workflow_interval(%s, 'maintenance', null, 6)", [ST])
check("E6j (S2): the owner sets the team's PM interval, and the site gets its check", s2_interval() == [(6,)])
check("E6j (S2): the admin here holds no seat", worker(SA, ST) is False and one(SA, "select public.is_team_admin(%s)", [ST]) is True)
try:
    act(SA, "select public.set_workflow_interval(%s, 'maintenance', null, 12)", [ST])
    got = s2_interval()
except psycopg.Error as e:
    got = f"{e.sqlstate}: {str(e).splitlines()[0]}"
check("E6j (S2): an admin without a seat changes it, as they can the test lists", got == [(12,)], str(got))
try:
    act(SA, "select public.set_workflow_interval(%s, 'maintenance', %s, 3)", [ST, SC])
    got = s2_interval()
except psycopg.Error as e:
    got = f"{e.sqlstate}: {str(e).splitlines()[0]}"
check("E6j (S2): …and a client's own", got == [(3,)], str(got))
refused("E6j (S2): a plain member without a seat still can't (owners and admins only)", SM,
        "select public.set_workflow_interval(%s, 'maintenance', null, 9)", [ST], contains="owner or admin")
act(SA, "update public.compliance_items set last_done_on = current_date where team_id = %s", [ST])
check("E6j (S2): the admin without a seat still can't change a check itself",
      su("select last_done_on from public.compliance_items where team_id = %s", [ST]) == [(None,)])
S2_TOK = su("select reminder_token from public.compliance_items where team_id = %s", [ST])[0][0]
try:
    with db.transaction():
        db.execute("select set_config('request.jwt.claim.sub', %s, true)", [str(SA)])
        db.execute("set local role authenticated")
        db.execute("select public.set_workflow_interval(%s, 'maintenance', null, 12)", [ST])
        db.execute("select * from public.reminder_opt_out(%s)", [S2_TOK])
    check("E6j (S2): …and the mark ends with the call: a later write in the same transaction is checked", False,
          "the later write went through")
except psycopg.Error as e:
    check("E6j (S2): …and the mark ends with the call: a later write in the same transaction is checked",
          e.sqlstate == "PT403", f"{e.sqlstate}: {str(e).splitlines()[0]}")

# Re-run: since-when kept, not reset.
fs_before = su("select free_since from public.subscriptions where team_id = %s", [GF])[0][0]
os_before = su("select owner_since from public.team_members where team_id = %s and role = 'owner'", [GX])[0][0]
run_file(NEW / "0021_free_teams_and_custom_list.sql")
check("E6g: 0021 re-runs, keeping when teams became Free and when owners became owners",
      su("select free_since from public.subscriptions where team_id = %s", [GF])[0][0] == fs_before
      and su("select owner_since from public.team_members where team_id = %s and role = 'owner'", [GX])[0][0] == os_before
      and verification("0021_free_teams_and_custom_list.sql")["trades_set"])
check("E6g: …and the handed-over team still has none", g_ent(G4, GX)["visit_limit"] == 0)
check("E6j: …and the people's counts are kept", owner_count(J1, "electrical") == 2 and owner_count(J3, "av") == 2)

# ── E6k: Stripe's own pause keeps the month that was paid for (0023) ─────────
print("\n— Step E6k: a subscription paused in Stripe keeps the month it paid for")
v = verification("0023_paused_subscription.sql")
check("E6k: 0023's check: one shape of apply_billing(), the webhook's alone, and a pause keeps the paid month",
      v["webhook_can_call"] and v["others_cannot_call"] and v["one_shape"] and v["pause_keeps_paid_month"], str(v))


def k_bill(team, at, tag, **kw):
    """An event about that team's own subscription, one seat and the add-on."""
    return e6c_bill(team, at, sub=f"sub_{tag}", customer=f"cus_{tag}", seats=1, addons=["qld_electrical"], **kw)[1]


# As seen on 28 December: Stripe's 'paused' sends the moment of the pause as the period's end.
K_NOW = su("select date_trunc('second', now())")[0][0]
K_CUT = K_NOW - timedelta(minutes=1)
K_END = K_NOW + timedelta(days=30)
K1_U, K1_T = e3_team("Paused Whole Sparks")
_, K1_L = add_site(K1_U, K1_T, "Paused Whole House")
k_bill(K1_T, 0, "k1", period=K_END)
r = k_bill(K1_T, 10, "k1", status="paused", paused=True, period=K_CUT)
check("E6k: Stripe's own pause, sent with the period cut short: still Pro until the paid month's end",
      r["is_pro"] is True and e6c_paused(K1_T) == ("active", K_END), f"{r} {e6c_paused(K1_T)}")
check("E6k: …keeping its add-on, with no 'removed' notice",
      r["packs_removed"] == [] and ("qld_electrical", "addon") in e1_packs(K1_T) and e1_notices(K1_T) == [], f"{r} {e1_notices(K1_T)}")
ent = one(K1_U, "select public.team_entitlements(%s)", [K1_T])
check("E6k: …and the app is told Pro, and the date it ends",
      ent["is_pro"] is True and datetime.fromisoformat(ent["paused_until"]) == K_END, str(ent["paused_until"]))
start_visit(K1_U, K1_T, K1_L, "qld_smoke_alarm")
check("E6k: …and a visit under the add-on starts", True)
r = k_bill(K1_T, 20, "k1", status="paused", paused=True, period=K_CUT)
check("E6k: another event while it's paused doesn't move the date", r["is_pro"] is True and e6c_paused(K1_T)[1] == K_END, str(e6c_paused(K1_T)))
r = k_bill(K1_T, 30, "k1", period=K_END + timedelta(days=5))
check("E6k: resumed: the date is cleared", r["is_pro"] is True and e6c_paused(K1_T) == ("active", None), str(e6c_paused(K1_T)))
r = k_bill(K1_T, 40, "k1", status="paused", paused=True, period=K_CUT)
check("E6k: paused again: until the end of the new period", e6c_paused(K1_T)[1] == K_END + timedelta(days=5), str(e6c_paused(K1_T)))

K2_U, K2_T = e3_team("Paused Twice Sparks")
k_bill(K2_T, 0, "k2", period=K_END)
k_bill(K2_T, 10, "k2", paused=True, period=K_END)
k_bill(K2_T, 20, "k2", paused=True, period=K_END + timedelta(days=30))
r = k_bill(K2_T, 30, "k2", status="paused", paused=True, period=K_CUT)
check("E6k: payments paused first, then the subscription: the first pause's date stays",
      r["is_pro"] is True and e6c_paused(K2_T)[1] == K_END, str(e6c_paused(K2_T)))

K3_U, K3_T = e3_team("Paused Overdue Sparks")
K3_FAILED = K_NOW - timedelta(days=3)
k_bill(K3_T, 0, "k3", period=K_NOW - timedelta(days=3))
k_bill(K3_T, 10, "k3", kind="invoice.payment_failed", status="past_due", past_due_since=K3_FAILED, period=K_END)
r = k_bill(K3_T, 20, "k3", status="paused", paused=True, period=K_CUT)
check("E6k: paused while a payment is overdue: until day 7 of that, not a month nobody paid for",
      r["is_pro"] is True and e6c_paused(K3_T)[1] == K3_FAILED + timedelta(days=7), str(e6c_paused(K3_T)))

K4_U, K4_T = e3_team("Paused Late Sparks")
k_bill(K4_T, 0, "k4", period=K_NOW - timedelta(hours=1))
r = k_bill(K4_T, 10, "k4", status="paused", paused=True, period=K_CUT)
check("E6k: paused once the paid month is over: Free, and the add-on goes",
      r["is_pro"] is False and e1_packs(K4_T) == [("vic_rental", "starter")]
      and e1_notices(K4_T)[-1] == {"packs": ["qld_electrical"], "reason": "subscription_ended"}, f"{r} {e1_notices(K4_T)}")

K5_U, K5_T = e3_team("Paused New Sparks")
k_bill(K5_T, 0, "k5a", period=K_END)
k_bill(K5_T, 10, "k5a", kind="customer.subscription.deleted", status="canceled", period=K_END)
r = k_bill(K5_T, 20, "k5b", status="paused", paused=True, period=K_CUT)
check("E6k: a new subscription that starts paused doesn't get an ended one's month",
      r["is_pro"] is False and e6c_paused(K5_T)[1] == K_CUT, f"{r} {e6c_paused(K5_T)}")

# ── E6j (S3): an older file re-run by itself, then every one after it ────────
print("\n— Step E6j: an older file re-run by itself, then the ones after it")


def invite_overloads():
    return sorted(r[0] for r in su("""select oid::regprocedure::text from pg_proc
                                         where proname = 'create_invite' and pronamespace = 'public'::regnamespace"""))


def seat_trigger():
    return su("select pg_get_triggerdef(oid) from pg_trigger where tgname = 'team_members_gate_seats'")[0][0]


def fn_def(signature):
    return su("select pg_get_functiondef(%s::regprocedure)", [signature])[0][0]


run_file(NEW / "0006_editions.sql")
refused("E6j (S3): 0006 re-run by itself: a two-argument invitation no longer resolves (two overloads)", WO,
        "select public.create_invite(%s, 'e6j-s3@observers.test')", [W2], sqlstate="42725")
check("E6j (S3): …the seat gate no longer watches seats, and a pause no longer ends Pro",
      "has_seat" not in seat_trigger() and "paused_until" not in fn_def("public.team_is_pro(uuid)"))
run_file(NEW / "0007_compliance_and_reports.sql")
check("E6j (S3): …and 0007 re-run by itself forgets who has room photos (0022)",
      "room_photos_on" not in fn_def("public.gate_attachment()")
      and verification("0022_room_photos.sql")["policy_checks_room"] is False)
for f in EDITIONS[1:]:
    run_file(NEW / f)
check("E6j (S3): every file after it, re-run in order, brings this phase's rules back",
      invite_overloads() == ["create_invite(uuid,text,text,boolean)"]
      and "has_seat" in seat_trigger() and "paused_until" in fn_def("public.team_is_pro(uuid)")
      and "Custom lists come with Pro" in fn_def("public.gate_visit_pack()")
      and "owner_usage" in fn_def("public.count_inspection(uuid)")
      and "pemcora.interval_write" in fn_def("public.set_workflow_interval(uuid,text,uuid,integer)")
      and verification("0020_observers.sql")["tokens_hidden"]
      and "room_photos_on" in fn_def("public.gate_attachment()")
      and verification("0022_room_photos.sql")["policy_checks_room"]
      and verification("0023_paused_subscription.sql")["pause_keeps_paid_month"], str(invite_overloads()))
check("E6j (S3): …and a two-argument invitation works again",
      one(WO, "select token from public.create_invite(%s, 'e6j-s3@observers.test')", [W2]) is not None)

# ── Room photos (0022) ──────────────────────────────────────────────────────
# Photos kept with a site's room, in two groups, with a full-quality file: a
# same-team room, the server's date, a short description, and, for now, only
# teams switched on in team_features (Pro too, once limits are on). It needs
# none of Phase E's files, and was first tested without them. Here it follows
# 0021, as its number does, and the end of this section tries it with them.
print("\n— Room photos: photos kept with a room (0022)")
RP_BEFORE = su("select count(*) from public.attachments")[0][0]
for attempt in (1, 2):
    try:
        run_file(NEW / "0022_room_photos.sql")
        check(f"RP: 0022 re-runs with photos there (run {attempt})", True)
    except psycopg.Error as e:
        check(f"RP: 0022 re-runs with photos there (run {attempt})", False, str(e))
        sys.exit(1)
check("RP: …and the photos already there are kept", su("select count(*) from public.attachments")[0][0] == RP_BEFORE)
RP_SQL = (NEW / "0022_room_photos.sql").read_text()
RP_VERIFY = su(RP_SQL[RP_SQL.rindex("\nselect"):])[0]   # the file's last statement
check("RP: the verification query reads as its header says",
      tuple(RP_VERIFY) == (3, 1, 3, 1, 1, True, 2, 1, 0, 1, 0, 0), str(RP_VERIFY))


def rp_room(uid, team, lid, name):
    floor = uuid.uuid4()
    room = uuid.uuid4()
    act(uid, "insert into public.floors (id, location_id, team_id, label) values (%s, %s, %s, 'Ground')", [floor, lid, team])
    act(uid, "insert into public.rooms (id, floor_id, team_id, name) values (%s, %s, %s, %s)", [room, floor, team, name])
    return room


def rp_photo(uid, team, room, category="general", caption="", extra=None, upload=True):
    """Both files, then the record, as the app does it."""
    base = f"{team}/rooms/{room}/{uuid.uuid4()}"
    shown, original = f"{base}.jpg", f"{base}-original.jpg"
    if upload:
        for p in (shown, original):
            act(uid, "insert into storage.objects (bucket_id, name) values ('evidence', %s)", [p])
    cols = {"team_id": team, "room_id": room, "category": category, "storage_path": shown,
            "original_path": original, "caption": caption, **(extra or {})}
    sql = (f"insert into public.attachments ({', '.join(cols)}) "
           f"values ({', '.join(['%s'] * len(cols))}) returning id")
    return one(uid, sql, list(cols.values()))


def rp_site(uid, team, address):
    cid, lid = uuid.uuid4(), uuid.uuid4()
    act(uid, "insert into public.clients (id, team_id, name) values (%s, %s, %s)", [cid, team, f"Client of {address}"])
    act(uid, "insert into public.locations (id, client_id, team_id, address, suburb) values (%s, %s, %s, %s, 'Elsewhere')",
        [lid, cid, team, address])
    return lid


# Three teams: A's is Pro (section E), X's is on Free, and W's is on Free and
# switched on by M.D.
W = user("switched-on@room-photos.test")
TW = one(W, "select id from public.create_organisation('Switched On', 'provider', 'av')")
RP_ROOM = rp_room(A, TA, LOCS[0], "Kitchen")
RP_ROOM2 = rp_room(A, TA, LOCS[0], "Laundry")
RPX_ROOM = rp_room(X, TX, rp_site(X, TX, "9 Other St"), "Lounge")
RPW_ROOM = rp_room(W, TW, rp_site(W, TW, "3 Switch St"), "Office")

# ── The switch is M.D.'s alone ──────────────────────────────────────────────
refused("RP: a member can't switch room photos on for their team", W,
        "insert into public.team_features (team_id, room_photos) values (%s, true)", [TW], sqlstate="42501")
refused("RP: …nor read the switches", W, "select * from public.team_features", sqlstate="42501")
refused("RP: …nor ask the database's own check directly", W, "select public.room_photos_on(%s)", [TW], sqlstate="42501")

# ── With limits off, as the live project is today ───────────────────────────
su("update public.app_settings set enforce_limits = false")
check("RP: with limits off, a team that isn't switched on has no room photos",
      one(X, "select public.room_photos_allowed(%s)", [TX]) is False)
refused("RP: …can't record one", X,
        "insert into public.attachments (team_id, room_id, category, storage_path) values (%s, %s, 'general', %s)",
        [TX, RPX_ROOM, f"{TX}/rooms/{RPX_ROOM}/x.jpg"], sqlstate="PT402")
refused("RP: …nor upload into its rooms folder", X,
        "insert into storage.objects (bucket_id, name) values ('evidence', %s)", [f"{TX}/rooms/{RPX_ROOM}/x.jpg"],
        sqlstate="42501")
RPX_LABEL = f"{TX}/assets/{uuid.uuid4()}/label.jpg"
act(X, "insert into storage.objects (bucket_id, name) values ('evidence', %s)", [RPX_LABEL])
act(X, "insert into public.attachments (team_id, storage_path, caption) values (%s, %s, 'Label')", [TX, RPX_LABEL])
check("RP: …while label photos keep their rule: anyone's, until limits are on", True)
refused("RP: with limits off, even a Pro team isn't switched on by being Pro", A,
        "insert into public.attachments (team_id, room_id, category, storage_path) values (%s, %s, 'general', %s)",
        [TA, RP_ROOM, f"{TA}/rooms/{RP_ROOM}/x.jpg"], sqlstate="PT402")

su("insert into public.team_features (team_id, room_photos) values (%s, true) "
   "on conflict (team_id) do update set room_photos = true, updated_at = now()", [TW])
check("RP: a team M.D. switches on has room photos", one(W, "select public.room_photos_allowed(%s)", [TW]) is True)
RPW1 = rp_photo(W, TW, RPW_ROOM, "general", "Taken while limits are off")
check("RP: …and adds one, with both its files",
      one(W, "select count(*) from public.attachments where id = %s and original_path is not null", [RPW1]) == 1
      and one(W, "select count(*) from storage.objects where bucket_id = 'evidence' and name like %s",
              [f"{TW}/rooms/{RPW_ROOM}/%"]) == 2)
check("RP: an outsider can't tell whether another team is switched on",
      one(X, "select public.room_photos_allowed(%s)", [TW]) is False)

# ── With limits on ──────────────────────────────────────────────────────────
su("update public.app_settings set enforce_limits = true")
check("RP: with limits on, a Pro team has room photos", one(A, "select public.room_photos_allowed(%s)", [TA]) is True)
check("RP: …a switched-on team keeps them", one(W, "select public.room_photos_allowed(%s)", [TW]) is True)
rp_photo(W, TW, RPW_ROOM, "issue", "Still allowed")
check("RP: …and still adds them, on Free", True)
refused("RP: …and a Free team that isn't switched on still can't", X,
        "insert into public.attachments (team_id, room_id, category, storage_path) values (%s, %s, 'general', %s)",
        [TX, RPX_ROOM, f"{TX}/rooms/{RPX_ROOM}/y.jpg"], contains="not available", sqlstate="PT402")
refused("RP: …nor upload into its rooms folder, while its label photos follow the Pro rule", X,
        "insert into storage.objects (bucket_id, name) values ('evidence', %s)", [f"{TX}/rooms/{RPX_ROOM}/y.jpg"],
        sqlstate="42501")

RP1 = rp_photo(A, TA, RP_ROOM, "general", "Switchboard behind the pantry door")
row = act(A, """select room_id, category, caption, created_by, taken_at > now() - interval '1 minute', original_path like %s
                  from public.attachments where id = %s""", [f"{TA}/rooms/{RP_ROOM}/%", RP1])[0]
check("RP: a Pro team adds a photo to its own room, in a group, with a description and its full-quality file",
      row[0] == RP_ROOM and row[1] == "general" and row[2] == "Switchboard behind the pantry door" and row[3] == A
      and row[4] and row[5], str(row))

# ── Groups ──────────────────────────────────────────────────────────────────
refused("RP: a room photo needs a group", A,
        "insert into public.attachments (team_id, room_id, storage_path) values (%s, %s, %s)",
        [TA, RP_ROOM, f"{TA}/rooms/{RP_ROOM}/nogroup.jpg"], sqlstate="23514")
refused("RP: …General or Issues, nothing else", A,
        "insert into public.attachments (team_id, room_id, category, storage_path) values (%s, %s, 'misc', %s)",
        [TA, RP_ROOM, f"{TA}/rooms/{RP_ROOM}/misc.jpg"], sqlstate="23514")
refused("RP: a label photo has no group", A,
        "insert into public.attachments (team_id, storage_path, category) values (%s, %s, 'general')",
        [TA, f"{TA}/assets/x/label.jpg"], sqlstate="23514")
act(A, "update public.attachments set category = 'issue' where id = %s", [RP1])
check("RP: a photo moves to Issues", one(A, "select category from public.attachments where id = %s", [RP1]) == "issue")
act(A, "update public.attachments set category = 'general' where id = %s", [RP1])
check("RP: …and back to General", one(A, "select category from public.attachments where id = %s", [RP1]) == "general")
refused("RP: …but can't lose its group", A, "update public.attachments set category = null where id = %s", [RP1], sqlstate="23514")

# ── The date is the server's ────────────────────────────────────────────────
RP2 = rp_photo(A, TA, RP_ROOM, "issue", "Old meter", extra={"taken_at": datetime(2020, 1, 1, tzinfo=timezone.utc), "created_by": X})
check("RP: a photo can't be backdated: the date sent is replaced by the server's",
      one(A, "select taken_at > now() - interval '1 minute' from public.attachments where id = %s", [RP2]) is True)
check("RP: who added it is the signed-in person, whatever the app says",
      one(A, "select created_by from public.attachments where id = %s", [RP2]) == A)
refused("RP: …nor moved back afterwards", A,
        "update public.attachments set taken_at = '2020-01-01' where id = %s", [RP2], sqlstate="42501")
refused("RP: …nor given to someone else", A,
        "update public.attachments set created_by = %s where id = %s", [X, RP2], sqlstate="42501")
act(A, "update public.attachments set caption = 'Meter box, east wall' where id = %s", [RP2])
check("RP: the description can be edited",
      one(A, "select caption from public.attachments where id = %s", [RP2]) == "Meter box, east wall")

# ── A description of at most 300 characters ─────────────────────────────────
act(A, "update public.attachments set caption = %s where id = %s", ["x" * 300, RP2])
check("RP: a 300-character description is kept", one(A, "select char_length(caption) from public.attachments where id = %s", [RP2]) == 300)
refused("RP: a 301-character description is refused on update", A,
        "update public.attachments set caption = %s where id = %s", ["x" * 301, RP2], sqlstate="23514")
refused("RP: …and on insert", A,
        "insert into public.attachments (team_id, room_id, category, storage_path, caption) values (%s, %s, 'general', %s, %s)",
        [TA, RP_ROOM, f"{TA}/rooms/{RP_ROOM}/long.jpg", "y" * 301], sqlstate="23514")

# ── Same team only, and nothing but the description and group changes ───────
refused("RP: a photo can't hang off another team's room", A,
        "insert into public.attachments (team_id, room_id, category, storage_path) values (%s, %s, 'general', %s)",
        [TA, RPX_ROOM, f"{TA}/rooms/{RPX_ROOM}/x.jpg"], sqlstate="42501")
refused("RP: …nor keep its full-quality file in another team's folder", A,
        "insert into public.attachments (team_id, room_id, category, storage_path, original_path) values (%s, %s, 'general', %s, %s)",
        [TA, RP_ROOM, f"{TA}/rooms/{RP_ROOM}/a.jpg", f"{TX}/rooms/{RPX_ROOM}/a.jpg"], sqlstate="42501")
refused("RP: an update can't move a photo onto another team's room", A,
        "update public.attachments set room_id = %s where id = %s", [RPX_ROOM, RP1], sqlstate="42501")
refused("RP: …nor onto another of the team's own rooms", A,
        "update public.attachments set room_id = %s where id = %s", [RP_ROOM2, RP1], sqlstate="42501")
refused("RP: …nor into another team", A,
        "update public.attachments set team_id = %s where id = %s", [TX, RP1])   # by 0007's keep_team(), first
refused("RP: …nor point it at other files", A,
        "update public.attachments set storage_path = %s where id = %s", [f"{TA}/rooms/{RP_ROOM}/other.jpg", RP1], sqlstate="42501")
refused("RP: …or another full-quality file", A,
        "update public.attachments set original_path = %s where id = %s", [f"{TA}/rooms/{RP_ROOM}/other.jpg", RP1], sqlstate="42501")
check("RP: another team can't see a room's photos",
      one(X, "select count(*) from public.attachments where room_id = %s", [RP_ROOM]) == 0)
check("RP: …or their files",
      one(X, "select count(*) from storage.objects where bucket_id = 'evidence' and name like %s", [f"{TA}/rooms/%"]) == 0)
act(X, "update public.attachments set category = 'issue' where id = %s", [RP1])   # RLS: matches nothing
check("RP: …or move one", one(A, "select category from public.attachments where id = %s", [RP1]) == "general")
act(X, "delete from public.attachments where id = %s", [RP1])
check("RP: …or delete one", su("select count(*) from public.attachments where id = %s", [RP1])[0][0] == 1)

# ── Deleting ────────────────────────────────────────────────────────────────
RP3 = rp_photo(A, TA, RP_ROOM, "general")
RP3_FILES = act(A, "select storage_path, original_path from public.attachments where id = %s", [RP3])[0]
act(A, "delete from storage.objects where bucket_id = 'evidence' and name in (%s, %s)", list(RP3_FILES))
act(A, "delete from public.attachments where id = %s", [RP3])
check("RP: a member deletes a photo and both its files",
      su("select count(*) from public.attachments where id = %s", [RP3])[0][0] == 0
      and su("select count(*) from storage.objects where name in (%s, %s)", list(RP3_FILES))[0][0] == 0)
act(A, "delete from public.rooms where id = %s", [RP_ROOM])
check("RP: deleting a room deletes its photos' records",
      su("select count(*) from public.attachments where room_id = %s", [RP_ROOM])[0][0] == 0
      and su("select count(*) from public.attachments where id in (%s, %s)", [RP1, RP2])[0][0] == 0)

# ── Label photos ────────────────────────────────────────────────────────────
RP_ASSET = one(A, "select id from public.assets where team_id = %s limit 1", [TA])
RP_LABEL = f"{TA}/assets/{RP_ASSET}/{uuid.uuid4()}.jpg"
act(A, "insert into storage.objects (bucket_id, name) values ('evidence', %s)", [RP_LABEL])
act(A, "insert into public.attachments (team_id, asset_id, storage_path, caption, taken_at) values (%s, %s, %s, 'Label', '2021-06-01')",
    [TA, RP_ASSET, RP_LABEL])
check("RP: a label photo still saves as it did, dated by the server",
      one(A, "select taken_at > now() - interval '1 minute' from public.attachments where storage_path = %s", [RP_LABEL]) is True)
su("delete from public.assets where id = %s", [RP_ASSET])
check("RP: deleting its item still empties the photo's item, as the foreign key says",
      su("select asset_id is null from public.attachments where storage_path = %s", [RP_LABEL])[0][0] is True)
run_file(NEW / "0022_room_photos.sql")
check("RP: 0022 re-runs with room photos in place",
      su("select room_photos from public.team_features where team_id = %s", [TW])[0][0] is True)

# ── With Phase E: a seat to change them, and Pro as Stripe leaves it ────────
# 0020's seat rules and 0023's plan rules, on 0022's photos: the two were built
# on separate branches, so nothing before this tried them together.
print("\n— Room photos with Phase E: observers look, seats change, and Pro ending keeps the photos")
RPE_ROOM = rp_room(A, TA, LOCS[0], "Hallway")
RPE1 = rp_photo(A, TA, RPE_ROOM, "general", "Hallway as found")
RPE_FILES = act(A, "select storage_path, original_path from public.attachments where id = %s", [RPE1])[0]
RPE_TOK = one(A, "select token from public.create_invite(%s, 'rp-observer@room-photos.test', '', false)", [TA])
RPO = user("rp-observer@room-photos.test", invite_token=RPE_TOK)
check("RPE: the team has an observer", seat_of(TA, RPO) is False and worker(RPO, TA) is False, str(seat_of(TA, RPO)))


def rpe_photo():
    return su("select category, caption from public.attachments where id = %s", [RPE1])


def rpe_files():
    return su("select count(*) from storage.objects where bucket_id = 'evidence' and name in (%s, %s)", list(RPE_FILES))[0][0]


RPE_ADD = "insert into public.attachments (team_id, room_id, category, storage_path) values (%s, %s, 'general', %s)"
RPE_UP = "insert into storage.objects (bucket_id, name) values ('evidence', %s)"
RPE_ARGS = [TA, RPE_ROOM, f"{TA}/rooms/{RPE_ROOM}/observer.jpg"]
check("RPE: an observer has the section, the photo and both its files to look at",
      one(RPO, "select public.room_photos_allowed(%s)", [TA]) is True
      and one(RPO, "select caption from public.attachments where id = %s", [RPE1]) == "Hallway as found"
      and one(RPO, "select count(*) from storage.objects where bucket_id = 'evidence' and name in (%s, %s)", list(RPE_FILES)) == 2)
refused("RPE: …but can't add one", RPO, RPE_ADD, RPE_ARGS, sqlstate="PT403", contains="observer")
got = rls_alone(RPO, "attachments", RPE_ADD, RPE_ARGS)
check("RPE: …the policy alone refuses it too (two locks)", got[0] == "42501" and "row-level security" in got[1], str(got))
refused("RPE: …nor upload into the rooms folder, whose own policy would let the team in", RPO, RPE_UP, RPE_ARGS[2:], sqlstate="42501")
act(RPO, "update public.attachments set category = 'issue', caption = 'Changed' where id = %s", [RPE1])
act(RPO, "delete from storage.objects where bucket_id = 'evidence' and name in (%s, %s)", list(RPE_FILES))
act(RPO, "delete from public.attachments where id = %s", [RPE1])
check("RPE: …and moving, describing or deleting one changes nothing, its files included",
      rpe_photo() == [("general", "Hallway as found")] and rpe_files() == 2, f"{rpe_photo()} {rpe_files()}")

su("update public.subscriptions set seats = 20 where team_id = %s", [TA])
act(A, "select public.set_member_seat(%s, %s, true)", [TA, RPO])
rp_photo(RPO, TA, RPE_ROOM, "issue", "Now with a seat")
check("RPE: given a seat, the same person adds one", worker(RPO, TA) is True)

# A switched-on team on Free holds one seat, the owner's.
RPE_SECOND = user("rp-second@room-photos.test")
su_raw("insert into public.team_members (team_id, user_id, role, has_seat, seated_at) values (%s, %s, 'member', true, now())", [TW, RPE_SECOND])
check("RPE: on a switched-on Free team, a second person is an observer while limits are on", worker(RPE_SECOND, TW) is False)
refused("RPE: …so they can't add a photo", RPE_SECOND, RPE_ADD, [TW, RPW_ROOM, f"{TW}/rooms/{RPW_ROOM}/second.jpg"], sqlstate="PT403")
rp_photo(W, TW, RPW_ROOM, "general", "The owner still can")
check("RPE: …while its owner still can", True)

# Pro as Stripe leaves it: paused past the paid month, then resumed.
su("update public.subscriptions set paused_until = now() - interval '1 minute' where team_id = %s", [TA])
check("RPE: once a pause has ended Pro, the team no longer adds room photos",
      su("select public.team_is_pro(%s)", [TA])[0][0] is False and one(A, "select public.room_photos_allowed(%s)", [TA]) is False)
refused("RPE: …the database says so with the upgrade code", A, RPE_ADD, [TA, RPE_ROOM, f"{TA}/rooms/{RPE_ROOM}/paused.jpg"],
        contains="not available", sqlstate="PT402")
refused("RPE: …and so does the upload", A, RPE_UP, [f"{TA}/rooms/{RPE_ROOM}/paused.jpg"], sqlstate="42501")
check("RPE: …but the photos it has are kept, and still read",
      one(A, "select count(*) from public.attachments where room_id = %s", [RPE_ROOM]) == 2 and rpe_files() == 2)
su("update public.subscriptions set paused_until = null where team_id = %s", [TA])
rp_photo(A, TA, RPE_ROOM, "general", "Back on Pro")
check("RPE: resumed, it adds them again", one(A, "select public.room_photos_allowed(%s)", [TA]) is True)

print(f"\n{passes} passed, {failures} failed")
sys.exit(1 if failures else 0)
