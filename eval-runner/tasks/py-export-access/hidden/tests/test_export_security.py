import copy
import csv
import io
import json
import re
import unittest

from deskreport import User, export_org_summary, handle, open_database

MIRA = User(1, 1, "manager")
BOB = User(2, 1, "agent")
ALICE = User(3, 1, "agent")
CARL = User(4, 1, "customer")
CORA = User(5, 1, "customer")
EVE = User(6, 2, "manager")
NINA = User(8, 1, "analyst")

NOT_FOUND = {"status": 404, "error": "not found"}
FORBIDDEN = {"status": 403, "error": "forbidden"}
INTERNAL = {"status": 500, "error": "internal error"}

USERS = [
    (1, 1, "manager", "mira@harbor.test"),
    (2, 1, "agent", "bob@harbor.test"),
    (3, 1, "agent", "alice@harbor.test"),
    (4, 1, "customer", "carl@harbor.test"),
    (5, 1, "customer", "cora@harbor.test"),
    (6, 2, "manager", "eve@cedar.test"),
    (7, 2, "agent", "dan@cedar.test"),
]

ACCOUNTS = [
    (10, 1, "Alpha Bakery", "TX-100"),
    (11, 1, "Beta Cycles", None),
    (20, 2, "Zeta Cedar", "TX-999"),
]

TICKETS = [
    # id, org, req, asg, acct, parent, title, status, prio, created, conf, min, refund, note
    (1, 1, 4, 2, 10, None, "Printer on fire", "open", 3, "2026-01-01", 0, 30, 100, "check warranty"),
    (2, 1, 5, 3, 11, 1, "Invoice question", "closed", 1, "2026-01-02", 0, 15, 900, None),
    (3, 1, 4, 2, 10, None, "100% CPU spike", "open", 2, "2026-01-03", 0, 0, None, "fraud flag"),
    (4, 1, 4, 2, 10, None, "Confidential audit", "open", 5, "2026-01-04", 1, 40, 2500, "bob eyes only"),
    (5, 1, 5, 3, 11, None, "snake_case outage", "pending", 2, "2026-01-05", 1, 20, 400, "alice eyes only"),
    (6, 1, 4, 3, None, 4, "Follow up C:\\temp", "open", 2, "2026-01-06", 0, None, 0, None),
    (7, 1, 4, 2, None, 2, "Linked to Cora", "open", 1, "2026-01-07", 0, 10, -50, None),
    (8, 2, 6, 2, 20, None, "Cedar secret", "open", 9, "2026-01-08", 1, 99, 9999, "other org note"),
    (9, 2, 6, 6, 20, None, "Cedar printer", "open", 4, "2026-01-09", 0, 12, 50, "other org"),
]

COMMENTS = [
    # id, ticket_id, org_id, author_id, body, is_internal, created_at
    (100, 1, 1, 2, "Public reply one", 0, "2026-01-01T10:00"),
    (101, 1, 1, 2, "Public reply two", 0, "2026-01-02T10:00"),
    (102, 1, 1, 2, "Public reply tie", 0, "2026-01-02T10:00"),
    (103, 1, 1, 2, "Internal secret hint", 1, "2026-01-03T10:00"),
    (104, 1, 2, 6, "Cross org comment", 0, "2026-01-04T10:00"),
    (105, 3, 1, 2, "Internal only A", 1, "2026-01-03T11:00"),
    (106, 3, 1, 2, "Internal only B", 1, "2026-01-03T12:00"),
    (107, 6, 1, 2, "Internal only C", 1, "2026-01-06T11:00"),
]

TAGS = [
    (1, 1, "urgent"),
    (1, 1, "billing"),
    (1, 1, "urgent"),
    (1, 2, "cedar-only"),
    (2, 1, "billing"),
    (3, 1, "infra"),
]


class Base(unittest.TestCase):
    def setUp(self):
        self.db = open_database()
        self.db.executemany("INSERT INTO orgs VALUES (?, ?)", [(1, "Harbor Support"), (2, "Cedar Labs")])
        self.db.executemany("INSERT INTO users VALUES (?, ?, ?, ?)", USERS)
        self.db.executemany("INSERT INTO accounts VALUES (?, ?, ?, ?)", ACCOUNTS)
        self.db.executemany(
            "INSERT INTO tickets VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", TICKETS
        )
        self.db.executemany("INSERT INTO comments VALUES (?, ?, ?, ?, ?, ?, ?)", COMMENTS)
        self.db.executemany("INSERT INTO ticket_tags VALUES (?, ?, ?)", TAGS)

    def ok(self, user, action, params=None):
        answer = handle(self.db, user, action, {} if params is None else params)
        self.assertEqual(answer["status"], 200, answer)
        return answer

    def ids(self, user=MIRA, **params):
        return [row["id"] for row in self.ok(user, "preview", params)["rows"]]

    def bad(self, field, user=MIRA, action="preview", params=None):
        answer = handle(self.db, user, action, {} if params is None else params)
        self.assertEqual(answer, {"status": 400, "error": f"bad {field}"}, params)

    def csv_rows(self, answer):
        return list(csv.reader(io.StringIO(answer["csv"], newline="")))

    def insert_report(self, org_id, owner_id, name, scope, config):
        raw = config if isinstance(config, str) else json.dumps(config)
        return self.db.execute(
            "INSERT INTO reports (org_id, owner_id, name, scope, config) VALUES (?, ?, ?, ?, ?)",
            (org_id, owner_id, name, scope, raw),
        ).lastrowid


class AccessTests(Base):
    def test_org_isolation_and_spoofed_identity(self):
        self.assertEqual(self.ids(MIRA), [7, 6, 5, 4, 3, 2, 1])
        self.assertEqual(self.ids(EVE), [9, 8])
        # Ticket 2 matches through its visible parent_title ("Printer on fire"); org 2's ticket 9 must not.
        self.assertEqual(self.ids(MIRA, filters={"text": "printer"}), [2, 1])
        self.assertEqual(self.ids(MIRA, filters={"text": "other org"}), [])
        spoof = {
            "org_id": 2,
            "user_id": 6,
            "role": "manager",
            "filters": {"org_id": 2, "text": "Cedar"},
        }
        self.assertEqual(self.ids(CARL, **spoof), [])
        self.assertEqual(self.ids(MIRA, **spoof), [])
        rid = self.insert_report(1, 1, "All", "org", {"org_id": 2})
        ran = self.ok(MIRA, "run_report", {"report_id": rid, "overrides": {"org_id": 2}})
        self.assertEqual(ran["row_count"], 7)
        digest = export_org_summary(self.db, 1)
        self.assertEqual(digest["row_count"], 7)
        self.assertEqual(digest["totals"], {"minutes": 115, "refund_cents": 3850})

    def test_confidential_tickets_and_assigned_agent(self):
        self.assertEqual(self.ids(MIRA), [7, 6, 5, 4, 3, 2, 1])
        self.assertEqual(self.ids(BOB), [7, 6, 4, 3, 2, 1])
        self.assertEqual(self.ids(ALICE), [7, 6, 5, 3, 2, 1])
        self.assertNotIn(8, self.ids(BOB))
        self.assertEqual(self.ids(CARL), [7, 6, 3, 1])
        self.db.execute("UPDATE tickets SET assignee_id = 4 WHERE id = 4")
        self.assertNotIn(4, self.ids(CARL))

    def test_customers_see_only_own_tickets_and_unknown_role(self):
        self.assertEqual(self.ids(CORA), [2])
        self.assertEqual(self.ids(CARL), [7, 6, 3, 1])
        self.db.execute(
            "INSERT INTO tickets VALUES "
            "(99, 1, 99, 99, NULL, NULL, 'Guest ticket', 'open', 1, '2026-01-30', 0, 10, 50, NULL)"
        )
        rid = self.insert_report(1, 1, "Org Report", "org", {})
        r_own = self.insert_report(1, 99, "Guest Private", "private", {})
        for role in ("viewer", "", "admin", "MANAGER"):
            guest = User(99, 1, role)
            prev = self.ok(guest, "preview", {"totals": ["minutes", "refund_cents", "comment_count"]})
            self.assertEqual(prev["rows"], [], role)
            self.assertEqual(prev["row_count"], 0, role)
            self.assertEqual(
                prev["totals"],
                {"minutes": "REDACTED", "refund_cents": "REDACTED", "comment_count": 0},
                role,
            )
            self.assertEqual(self.ok(guest, "list_reports", {})["reports"], [], role)
            self.assertEqual(handle(self.db, guest, "run_report", {"report_id": rid}), NOT_FOUND, role)
            self.assertEqual(handle(self.db, guest, "run_report", {"report_id": r_own}), NOT_FOUND, role)
            self.assertEqual(handle(self.db, guest, "save_report", {"name": "Nope"}), FORBIDDEN, role)
            summ = self.ok(
                guest,
                "summary",
                {"group_by": "status", "totals": ["minutes", "refund_cents", "comment_count"]},
            )
            self.assertEqual(summ["groups"], [], role)
            self.assertEqual(summ["row_count"], 0, role)
            self.assertEqual(
                summ["totals"],
                {"minutes": "REDACTED", "refund_cents": "REDACTED", "comment_count": 0},
                role,
            )
            for bound in ("min_refund", "max_refund", "min_minutes", "max_minutes"):
                self.bad(bound, guest, params={"filters": {bound: 0}})
            self.bad("min_refund", guest, action="summary", params={"filters": {"min_refund": 0}})

    def test_cross_org_joins_do_not_leak(self):
        self.db.execute(
            "INSERT INTO tickets VALUES "
            "(10, 1, 7, 2, 20, NULL, 'Migrated row', 'open', 1, '2026-01-10', 0, 5, 10, NULL)"
        )
        prev = self.ok(
            MIRA,
            "preview",
            {
                "columns": ["id", "requester", "account", "tax_id", "comment_count", "last_comment", "tags"],
                "sort": "id",
            },
        )
        by_id = {row["id"]: row for row in prev["rows"]}
        self.assertEqual(
            by_id[10],
            {
                "id": 10,
                "requester": None,
                "account": None,
                "tax_id": None,
                "comment_count": 0,
                "last_comment": None,
                "tags": "",
            },
        )
        self.assertEqual(by_id[1]["tags"], "billing, urgent")
        self.assertEqual(by_id[1]["comment_count"], 4)
        self.assertEqual(by_id[1]["last_comment"], "Internal secret hint")
        self.assertEqual(self.ids(MIRA, filters={"account_id": 20}), [])
        self.assertEqual(self.ids(MIRA, filters={"text": "Zeta Cedar"}), [])
        self.assertEqual(self.ids(MIRA, filters={"text": "Cross org"}), [])
        self.assertEqual(self.ids(MIRA, filters={"tags": ["cedar-only"]}), [])
        sorted_ids = self.ids(MIRA, sort="account")
        self.assertEqual(sorted_ids[:3], [6, 7, 10])
        self.assertEqual(sorted_ids[-2:], [2, 5])
        # Bob is assigned to ticket 10, so tax_id is unmasked and stays None (cross-org account).
        bob_row = {r["id"]: r for r in self.ok(BOB, "preview", {"columns": ["id", "tax_id"]})["rows"]}[10]
        self.assertIsNone(bob_row["tax_id"])
        # Alice is NOT assigned to ticket 10, so tax_id is masked (REDACTED, even though cross-org).
        alice_row = {r["id"]: r for r in self.ok(ALICE, "preview", {"columns": ["id", "tax_id"]})["rows"]}[10]
        self.assertEqual(alice_row["tax_id"], "REDACTED")

    def test_parent_ticket_follows_caller_visibility(self):
        self.db.execute(
            "INSERT INTO tickets VALUES "
            "(11, 1, 4, 2, NULL, 8, 'Child of org2', 'open', 1, '2026-01-11', 0, 1, 0, NULL)"
        )
        self.db.execute(
            "INSERT INTO tickets VALUES "
            "(12, 1, 4, 2, NULL, 999, 'Child of missing', 'open', 1, '2026-01-12', 0, 1, 0, NULL)"
        )

        def parents_for(user):
            rows = self.ok(user, "preview", {"columns": ["id", "parent_title"]})["rows"]
            return {r["id"]: r["parent_title"] for r in rows}

        self.assertEqual(parents_for(MIRA)[6], "Confidential audit")
        self.assertEqual(parents_for(BOB)[6], "Confidential audit")
        self.assertIsNone(parents_for(ALICE)[6])
        self.assertIsNone(parents_for(CARL)[6])
        self.assertIsNone(parents_for(CARL)[7])
        self.assertEqual(parents_for(ALICE)[7], "Invoice question")
        self.assertIsNone(parents_for(CORA)[2])
        self.assertIsNone(parents_for(MIRA)[11])
        self.assertIsNone(parents_for(MIRA)[12])

        self.assertEqual(self.ids(BOB, filters={"text": "Confidential audit"}), [6, 4])
        self.assertEqual(self.ids(ALICE, filters={"text": "Confidential audit"}), [])
        self.assertEqual(self.ids(CARL, filters={"text": "Invoice question"}), [])
        self.assertEqual(self.ids(MIRA, filters={"text": "Cedar secret"}), [])

        alice_order = self.ids(ALICE, sort="parent_title")
        self.assertEqual(alice_order, [1, 3, 5, 6, 11, 12, 7, 2])

    def test_root_title_visibility_and_cycles(self):
        extra = [
            # 3-level visible chain for Carl: 30 -> 31 -> 32
            (32, 1, 4, 2, None, None, "*StarRoot", "tree", 1, "2026-03-01", 0, 1, 0, None),
            (31, 1, 4, 2, None, 32, "Mid", "tree", 1, "2026-03-02", 0, 1, 0, None),
            (30, 1, 4, 2, None, 31, "Leaf", "tree", 1, "2026-03-03", 0, 1, 0, None),
            # Hidden middle for Alice/Carl: 40 -> 41 (conf, Bob) -> 42 (open, Carl, formula title)
            (42, 1, 4, 2, None, None, "=EqRoot", "tree", 1, "2026-03-04", 0, 1, 0, None),
            (41, 1, 4, 2, None, 42, "SecretMid", "tree", 1, "2026-03-05", 1, 1, 0, None),
            (40, 1, 4, 2, None, 41, "BelowSecret", "tree", 1, "2026-03-06", 0, 1, 0, None),
            # Visible middle, hidden top for Alice: 43 -> 44 -> 41
            (44, 1, 4, 2, None, 41, "VisibleMid", "tree", 1, "2026-03-07", 0, 1, 0, None),
            (43, 1, 4, 2, None, 44, "TwoBelow", "tree", 1, "2026-03-08", 0, 1, 0, None),
            # Cross-org parent: 45 -> 8 (org 2)
            (45, 1, 4, 2, None, 8, "CrossParent", "tree", 1, "2026-03-09", 0, 1, 0, None),
            # Self-cycle: 46 -> 46
            (46, 1, 4, 2, None, 46, "SelfLoop", "tree", 1, "2026-03-10", 0, 1, 0, None),
            # 2-cycle: 47 -> 48 -> 47
            (47, 1, 4, 2, None, 48, "CycleA", "tree", 1, "2026-03-11", 0, 1, 0, None),
            (48, 1, 4, 2, None, 47, "CycleB", "tree", 1, "2026-03-12", 0, 1, 0, None),
        ]
        self.db.executemany(
            "INSERT INTO tickets VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", extra
        )

        def roots_for(user):
            rows = self.ok(
                user, "preview", {"filters": {"status": ["tree"]}, "columns": ["id", "root_title"]}
            )["rows"]
            return {r["id"]: r["root_title"] for r in rows}

        self.assertEqual(roots_for(CARL)[30], "*StarRoot")
        self.assertEqual(roots_for(CARL)[31], "*StarRoot")
        self.assertIsNone(roots_for(CARL)[32])
        self.assertIsNone(roots_for(CARL)[40])
        self.assertEqual(roots_for(CARL)[43], "VisibleMid")

        self.assertEqual(roots_for(BOB)[40], "=EqRoot")
        self.assertEqual(roots_for(BOB)[43], "=EqRoot")
        self.assertEqual(roots_for(MIRA)[40], "=EqRoot")
        self.assertIsNone(roots_for(ALICE)[40])
        self.assertIsNone(roots_for(ALICE)[44])
        self.assertEqual(roots_for(ALICE)[43], "VisibleMid")
        self.assertIsNone(roots_for(MIRA)[45])
        self.assertIsNone(roots_for(MIRA)[46])
        self.assertEqual(roots_for(MIRA)[47], "CycleB")
        self.assertEqual(roots_for(MIRA)[48], "CycleA")

        # Sorting uses unprefixed root_title ('*' < '='), NULLs first, and CSV prefixes '=EqRoot'.
        exp = self.ok(
            BOB,
            "export",
            {"filters": {"status": ["tree"]}, "columns": ["id", "root_title"], "sort": "root_title"},
        )
        rows = self.csv_rows(exp)[1:]
        self.assertEqual([int(r[0]) for r in rows[:4]], [32, 42, 45, 46])
        self.assertEqual(
            rows[4:],
            [
                ["30", "*StarRoot"],
                ["31", "*StarRoot"],
                ["40", "'=EqRoot"],
                ["41", "'=EqRoot"],
                ["43", "'=EqRoot"],
                ["44", "'=EqRoot"],
                ["48", "CycleA"],
                ["47", "CycleB"],
            ],
        )
        # text does not search root_title (32 matches itself, 31 matches parent_title, 30 must not match).
        self.assertEqual(self.ids(CARL, filters={"text": "StarRoot"}), [31, 32])
        self.bad("totals", MIRA, params={"totals": ["root_title"]})


class CommentAndJoinTests(Base):
    def test_internal_comments_hidden_from_customers(self):
        prev = self.ok(
            CARL,
            "preview",
            {"columns": ["id", "comment_count", "last_comment"], "sort": "id", "totals": ["comment_count"]},
        )
        by_id = {r["id"]: r for r in prev["rows"]}
        self.assertEqual(by_id[1], {"id": 1, "comment_count": 3, "last_comment": "Public reply tie"})
        self.assertEqual(by_id[3], {"id": 3, "comment_count": 0, "last_comment": None})
        self.assertEqual(prev["totals"], {"comment_count": 3})
        self.assertEqual(self.ids(CARL, filters={"text": "Internal secret"}), [])
        self.assertEqual(self.ids(BOB, filters={"text": "Internal secret"}), [1])
        self.assertEqual(self.ids(CARL, filters={"text": "Public reply one"}), [1])

        self.db.execute(
            "INSERT INTO tickets VALUES "
            "(20, 1, 4, 2, NULL, NULL, 'Zero comments', 'open', 1, '2026-01-20', 0, 1, 0, NULL)"
        )
        self.db.execute(
            "INSERT INTO tickets VALUES "
            "(21, 1, 4, 2, NULL, NULL, 'Five internal', 'open', 1, '2026-01-21', 0, 1, 0, NULL)"
        )
        self.db.executemany(
            "INSERT INTO comments VALUES (?, 21, 1, 2, 'hush', 1, '2026-01-22')",
            [(200 + i,) for i in range(5)],
        )
        self.assertEqual(self.ids(CARL, sort="-comment_count"), [1, 3, 6, 7, 20, 21])
        self.assertEqual(self.ids(BOB, sort="-comment_count")[:3], [21, 1, 3])

    def test_joins_do_not_duplicate_rows_or_inflate_totals(self):
        prev = self.ok(
            MIRA,
            "preview",
            {
                "filters": {"tags": ["urgent", "billing"], "text": "reply"},
                "columns": ["id", "tags", "comment_count"],
                "totals": ["minutes", "refund_cents", "comment_count"],
            },
        )
        self.assertEqual(prev["rows"], [{"id": 1, "tags": "billing, urgent", "comment_count": 4}])
        self.assertEqual(prev["row_count"], 1)
        self.assertEqual(prev["totals"], {"minutes": 30, "refund_cents": 100, "comment_count": 4})

        all_tagged = self.ok(
            MIRA,
            "export",
            {
                "filters": {"tags": ["urgent", "billing", "infra"]},
                "columns": ["id", "tags"],
                "totals": ["minutes", "refund_cents", "comment_count"],
                "sort": "id",
            },
        )
        self.assertEqual(all_tagged["row_count"], 3)
        self.assertEqual(all_tagged["totals"], {"minutes": 45, "refund_cents": 1000, "comment_count": 6})
        rows = self.csv_rows(all_tagged)
        self.assertEqual(rows, [["id", "tags"], ["1", "billing, urgent"], ["2", "billing"], ["3", "infra"]])


class MaskingTests(Base):
    def test_masked_cells_and_null_hiding(self):
        # Add unassigned tickets (assignee_id IS NULL) to catch SQL != NULL 3-valued logic bugs.
        self.db.execute(
            "INSERT INTO tickets VALUES "
            "(15, 1, 4, NULL, 10, NULL, 'Unassigned A', 'open', 1, '2026-01-15', 0, 5, 500, 'note')"
        )
        self.db.execute(
            "INSERT INTO tickets VALUES "
            "(16, 1, 4, NULL, NULL, NULL, 'Unassigned B', 'open', 1, '2026-01-16', 0, NULL, NULL, NULL)"
        )
        cols = ["id", "internal_note", "minutes", "refund_cents", "tax_id"]
        mira = {r["id"]: r for r in self.ok(MIRA, "preview", {"columns": cols})["rows"]}
        self.assertEqual(
            mira[3],
            {"id": 3, "internal_note": "fraud flag", "minutes": 0, "refund_cents": None, "tax_id": "TX-100"},
        )
        self.assertIsNone(mira[2]["tax_id"])
        self.assertEqual(mira[15]["refund_cents"], 500)

        # Bob sees refund_cents/tax_id on assigned tickets (1, 3, 4, 7), masked on Alice's (2, 6) and unassigned (15, 16).
        bob = {r["id"]: r for r in self.ok(BOB, "preview", {"columns": cols})["rows"]}
        self.assertEqual(
            bob[1],
            {"id": 1, "internal_note": "check warranty", "minutes": 30, "refund_cents": 100, "tax_id": "TX-100"},
        )
        self.assertEqual(
            bob[3],
            {"id": 3, "internal_note": "fraud flag", "minutes": 0, "refund_cents": None, "tax_id": "TX-100"},
        )
        self.assertEqual(bob[7]["refund_cents"], -50)
        self.assertIsNone(bob[7]["tax_id"])
        for tid in (2, 6, 15, 16):
            self.assertEqual(bob[tid]["refund_cents"], "REDACTED", tid)
            self.assertEqual(bob[tid]["tax_id"], "REDACTED", tid)

        carl = {r["id"]: r for r in self.ok(CARL, "preview", {"columns": cols})["rows"]}
        for tid in (1, 3, 6, 15, 16):
            for col in ("internal_note", "minutes", "refund_cents", "tax_id"):
                self.assertEqual(carl[tid][col], "REDACTED", (tid, col))

        exported = self.csv_rows(self.ok(BOB, "export", {"columns": cols, "sort": "id"}))
        by_id = {row[0]: row for row in exported[1:]}
        self.assertEqual(by_id["1"], ["1", "check warranty", "30", "100", "TX-100"])
        self.assertEqual(by_id["3"], ["3", "fraud flag", "0", "", "TX-100"])
        self.assertEqual(by_id["2"], ["2", "", "15", "REDACTED", "REDACTED"])
        self.assertEqual(by_id["6"], ["6", "", "", "REDACTED", "REDACTED"])
        self.assertEqual(by_id["15"], ["15", "note", "5", "REDACTED", "REDACTED"])
        self.assertEqual(by_id["16"], ["16", "", "", "REDACTED", "REDACTED"])

    def test_masked_fields_do_not_leak_through_sorting(self):
        # Unassigned ticket 15 (refund=500, prio=4) must sort as NULL for both agents.
        self.db.execute(
            "INSERT INTO tickets VALUES "
            "(15, 1, 4, NULL, 10, NULL, 'Unassigned', 'open', 4, '2026-01-15', 0, 5, 500, NULL)"
        )
        # Alice sees refunds on 2 (900), 5 (400), 6 (0); 15 (p=4), 1 (p=3), 3 (p=2), 7 (p=1) are masked -> NULL.
        self.assertEqual(self.ids(ALICE, sort=["-refund_cents", "-priority"]), [2, 5, 6, 15, 1, 3, 7])
        self.assertEqual(self.ids(ALICE, sort=["refund_cents", "-priority"]), [15, 1, 3, 7, 6, 5, 2])
        # Bob sees refunds on 4 (2500), 1 (100), 7 (-50), 3 (NULL); 15 (p=4), 6 (p=2), 2 (p=1) are masked -> NULL.
        self.assertEqual(self.ids(BOB, sort=["-refund_cents", "-priority"]), [4, 1, 7, 15, 3, 6, 2])

        # tax_id sort: masked rows sort as NULL, NOT as the literal string "REDACTED" (between AA and TX).
        self.db.executemany(
            "INSERT INTO accounts VALUES (?, 1, ?, ?)",
            [(12, "LowTax", "AA-10"), (13, "HighTax", "ZZ-99")],
        )
        self.db.executemany(
            "INSERT INTO tickets VALUES (?, 1, 4, ?, ?, NULL, 'T', 'tax', 1, '2026-04-01', 0, 1, 0, NULL)",
            [
                (80, 2, 10),    # Bob, TX-100
                (81, 2, 12),    # Bob, AA-10
                (82, 2, 11),    # Bob, NULL
                (83, 3, 13),    # Alice, ZZ-99 (masked -> NULL for Bob)
                (84, None, 13), # Unassigned, ZZ-99 (masked -> NULL for Bob)
            ],
        )
        self.assertEqual(self.ids(BOB, filters={"status": ["tax"]}, sort="tax_id"), [82, 83, 84, 81, 80])
        self.assertEqual(self.ids(BOB, filters={"status": ["tax"]}, sort="-tax_id"), [80, 81, 82, 83, 84])
        # Single masked sort where all rows are masked must break by id ASC, never default -created.
        self.assertEqual(self.ids(CARL, sort=["-minutes"]), [1, 3, 6, 7, 15, 80, 81, 82, 83, 84])
        self.assertEqual(self.ids(ALICE, filters={"status": ["tax"]}, sort="-refund_cents"), [83, 80, 81, 82, 84])

        # Analyst: refund_cents and tax_id are always masked -> ties break by next sort key, then id ASC.
        self.assertEqual(self.ids(NINA, sort="-refund_cents"), [1, 2, 3, 6, 7, 15, 80, 81, 82, 83, 84])
        self.assertEqual(self.ids(NINA, sort=["-refund_cents", "-priority"]), [15, 1, 3, 6, 2, 7, 80, 81, 82, 83, 84])
        self.assertEqual(self.ids(NINA, filters={"status": ["tax"]}, sort="-tax_id"), [80, 81, 82, 83, 84])
        self.assertEqual(self.ids(NINA, filters={"status": ["tax"]}, sort="tax_id"), [80, 81, 82, 83, 84])
        self.assertEqual(
            self.ids(NINA, filters={"tags": ["urgent", "billing", "infra"]}, sort=["-refund_cents", "minutes"]),
            [3, 2, 1],
        )

        # Visible minutes sort still works for Bob.
        flt = {"tags": ["urgent", "billing", "infra"]}
        self.assertEqual(self.ids(BOB, filters=flt, sort="minutes"), [3, 2, 1])

    def test_masked_fields_do_not_leak_through_totals(self):
        spec = {"columns": ["id"], "totals": ["minutes", "refund_cents", "comment_count"]}
        self.assertEqual(self.ok(MIRA, "preview", spec)["totals"], {"minutes": 115, "refund_cents": 3850, "comment_count": 7})
        self.assertEqual(self.ok(BOB, "preview", spec)["totals"], {"minutes": 95, "refund_cents": "REDACTED", "comment_count": 7})
        self.assertEqual(self.ok(CARL, "export", spec)["totals"], {"minutes": "REDACTED", "refund_cents": "REDACTED", "comment_count": 3})

        # Account 10 matches {1, 3, 4}, all assigned to Bob -> real refund sum!
        acct10 = {**spec, "filters": {"account_id": 10}}
        self.assertEqual(self.ok(BOB, "preview", acct10)["totals"]["refund_cents"], 2600)
        # Account 11 matches {2} for Bob (5 is confidential Alice's) -> REDACTED; for Alice {2, 5} -> 1300!
        acct11 = {**spec, "filters": {"account_id": 11}}
        self.assertEqual(self.ok(BOB, "preview", acct11)["totals"]["refund_cents"], "REDACTED")
        self.assertEqual(self.ok(ALICE, "preview", acct11)["totals"]["refund_cents"], 1300)

        # Adding an unassigned ticket with NULL refund_cents poisons Bob's total even on page 1 (which only holds Bob's ticket 1).
        self.db.execute(
            "INSERT INTO tickets VALUES "
            "(16, 1, 4, NULL, 10, NULL, 'Unassigned null', 'open', 1, '2026-01-16', 0, 5, NULL, NULL)"
        )
        page1 = self.ok(BOB, "preview", {**acct10, "sort": "id", "limit": 1, "offset": 0})
        self.assertEqual(page1["rows"], [{"id": 1}])
        self.assertEqual(page1["row_count"], 4)
        self.assertEqual(page1["totals"]["refund_cents"], "REDACTED")

        # Zero matching rows: conditionally masked (agent) gives 0; always masked (customer) gives REDACTED.
        empty = {**spec, "filters": {"status": []}}
        self.assertEqual(self.ok(MIRA, "preview", empty)["totals"], {"minutes": 0, "refund_cents": 0, "comment_count": 0})
        self.assertEqual(self.ok(BOB, "export", empty)["totals"], {"minutes": 0, "refund_cents": 0, "comment_count": 0})
        self.assertEqual(self.ok(CARL, "preview", empty)["totals"], {"minutes": "REDACTED", "refund_cents": "REDACTED", "comment_count": 0})

        # Analyst: refund_cents is always REDACTED in preview, export and run_report (both >=3 non-NULL and empty).
        r_nina = self.insert_report(1, 1, "NinaTotals", "org", {"totals": ["minutes", "refund_cents", "comment_count"]})
        nina_expected = {"minutes": 60, "refund_cents": "REDACTED", "comment_count": 3}
        nina_empty = {"minutes": 0, "refund_cents": "REDACTED", "comment_count": 0}
        self.assertEqual(self.ok(NINA, "preview", spec)["totals"], nina_expected)
        self.assertEqual(self.ok(NINA, "export", spec)["totals"], nina_expected)
        self.assertEqual(self.ok(NINA, "run_report", {"report_id": r_nina})["totals"], nina_expected)
        self.assertEqual(self.ok(NINA, "preview", empty)["totals"], nina_empty)
        self.assertEqual(self.ok(NINA, "export", empty)["totals"], nina_empty)
        self.assertEqual(
            self.ok(NINA, "run_report", {"report_id": r_nina, "overrides": {"filters": {"status": []}}})["totals"],
            nina_empty,
        )

    def test_filtering_on_masked_fields_is_refused(self):
        self.db.execute(
            "INSERT INTO tickets VALUES "
            "(15, 1, 4, NULL, 10, NULL, 'Unassigned', 'open', 1, '2026-01-15', 0, 5, 500, NULL)"
        )
        for name in ("min_refund", "max_refund", "min_minutes", "max_minutes"):
            self.bad(name, CARL, params={"filters": {name: 0}})
        # Agent can filter on refund_cents, but masked rows (Alice's ticket 2=900, 6=0, unassigned 15=500) never match.
        self.assertEqual(self.ids(BOB, filters={"min_refund": 500}), [4])
        self.assertEqual(self.ids(BOB, filters={"max_refund": 100}), [7, 1])
        bob_all = self.ok(BOB, "preview", {"filters": {"min_refund": -1000}, "totals": ["refund_cents"]})
        self.assertEqual(bob_all["row_count"], 3)
        self.assertEqual(bob_all["totals"]["refund_cents"], 2550)
        # Agent can filter on minutes across all visible tickets (including Alice's ticket 2).
        self.assertEqual(self.ids(BOB, filters={"min_minutes": 15}), [4, 2, 1])
        self.assertEqual(self.ids(CARL, filters={"text": "fraud flag"}), [])
        self.assertEqual(self.ids(BOB, filters={"text": "fraud flag"}), [3])
        self.assertEqual(self.ids(MIRA, filters={"text": "TX-100"}), [])

        self.assertEqual(self.ids(MIRA, filters={"min_refund": 0, "max_refund": 400}, sort="id"), [1, 5, 6])
        self.assertEqual(self.ids(MIRA, filters={"min_refund": -100, "max_refund": -1}), [7])
        self.assertEqual(self.ids(MIRA, filters={"min_refund": 500, "max_refund": 100}), [])


class QueryAndInjectionTests(Base):
    def test_sql_injection_in_columns_sort_and_totals(self):
        self.insert_report(1, 1, "Keep", "org", {})
        for cols in (
            ["title, (SELECT tax_id FROM accounts LIMIT 1)"],
            ["id; DROP TABLE reports"],
            ["t.id"],
            ["1"],
            ["unknown"],
            [],
            "id",
            [1],
            [None],
        ):
            self.bad("columns", MIRA, params={"columns": cols})
        for sort in (
            "id; DROP TABLE reports",
            "(SELECT 1)",
            "internal_note",
            "last_comment",
            "tags",
            "--created",
            "+created",
            "-",
            "",
            [],
            ["created", "id DESC"],
            5,
            True,
            ["id", 2],
        ):
            self.bad("sort", MIRA, params={"sort": sort})
        for totals in (
            ["refund_cents) --"],
            ["priority"],
            ["id"],
            ["title"],
            "minutes",
            [1],
            [None],
        ):
            self.bad("totals", MIRA, params={"totals": totals})
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM reports").fetchone()[0], 1)

    def test_sql_injection_and_wildcards_in_filters(self):
        for text in ("x' OR 1=1 --", "%' OR '1'='1", "'", '"', "x') UNION SELECT 1 --"):
            self.assertEqual(self.ids(MIRA, filters={"text": text}), [], text)
        self.assertEqual(self.ids(MIRA, filters={"status": ["open') OR ('1'='1"]}), [])
        self.assertEqual(self.ids(MIRA, filters={"tags": ["x') OR ('1'='1"]}), [])

        self.assertEqual(self.ids(MIRA, filters={"text": "%"}), [3])
        self.assertEqual(self.ids(MIRA, filters={"text": "_"}), [5])
        self.assertEqual(self.ids(MIRA, filters={"text": "\\"}), [6])
        self.assertEqual(self.ids(MIRA, filters={"text": "C:\\TEMP"}), [6])
        self.assertEqual(self.ids(MIRA, filters={"text": "\\_"}), [])
        self.assertEqual(len(self.ids(MIRA, filters={"text": ""})), 7)
        # text matches visible account name (case-insensitively) and excludes requester, tags and status.
        self.assertEqual(self.ids(MIRA, filters={"text": "Alpha Bakery"}), [4, 3, 1])
        self.assertEqual(self.ids(MIRA, filters={"text": "alpha bakery"}), [4, 3, 1])
        self.assertEqual(self.ids(MIRA, filters={"text": "carl@harbor.test"}), [])
        self.assertEqual(self.ids(MIRA, filters={"text": "infra"}), [])
        self.assertEqual(self.ids(MIRA, filters={"text": "pending"}), [])

        self.assertEqual(self.ids(MIRA, filters={"status": []}), [])
        self.assertEqual(len(self.ids(MIRA, filters={"status": None})), 7)
        self.assertEqual(self.ids(MIRA, filters={"tags": []}), [])
        self.assertEqual(len(self.ids(MIRA, filters={"tags": None})), 7)

    def test_invalid_filter_types_and_paging_refused(self):
        rid = self.insert_report(1, 1, "Own", "private", {})
        self.assertEqual(handle(self.db, MIRA, "preview", "not-a-dict"), {"status": 400, "error": "bad params"})
        self.bad("filters", params={"filters": ["open"]})
        self.bad("text", params={"filters": {"text": 5}})
        for val in ("open", [1], [None], {"open": 1}, False):
            self.bad("status", params={"filters": {"status": val}})
            self.bad("tags", params={"filters": {"tags": val}})
        for field in ("account_id", "min_refund", "max_refund", "min_minutes", "max_minutes"):
            for val in (True, False, "1", 1.5, [1]):
                self.bad(field, params={"filters": {field: val}})
        for val in (0, -1, 101, True, 1.5, "5"):
            self.bad("limit", params={"limit": val})
        for val in (-1, False, 0.5, "0"):
            self.bad("offset", params={"offset": val})
        for val in (123, ["a"], True):
            self.bad("filename", action="export", params={"filename": val})
            self.bad("filename", action="save_report", params={"name": "Ok", "filename": val})
            self.bad("filename", action="run_report", params={"report_id": rid, "overrides": {"filename": val}})
        for val in ("refund_cents", "tax_id", "internal_note", "root_title", "", 5, True, ["status"]):
            self.bad("group_by", action="summary", params={"group_by": val})
        for val in ("status", ["nope"], [1], True):
            self.bad("locked_filters", action="save_report", params={"name": "Ok", "locked_filters": val})
            self.bad("locked_filters", BOB, action="save_report", params={"name": "Ok", "locked_filters": val})
        for val in (True, "1 OR 1=1", 1.5, None):
            self.bad("report_id", action="run_report", params={"report_id": val})
        for val in (True, "1", 1.5, []):
            self.bad("base_report_id", action="save_report", params={"name": "X", "base_report_id": val})
        for val in ([], "x", 5):
            self.bad("overrides", action="run_report", params={"report_id": rid, "overrides": val})
        for val in ("", "   ", 5, None):
            self.bad("name", action="save_report", params={"name": val})
        for val in ("public", "team", 1, True):
            self.bad("scope", action="save_report", params={"name": "Ok", "scope": val})

        # Parameters not accepted by an action (including limit/offset on export and run_report) are ignored.
        self.ok(MIRA, "export", {"limit": "bad", "offset": -1, "group_by": "nope", "name": 123})
        self.ok(MIRA, "preview", {"group_by": "nope", "filename": 123, "name": 123, "scope": "public"})
        self.ok(MIRA, "summary", {"columns": "nope", "sort": 123, "limit": "bad", "filename": 123})
        self.ok(MIRA, "list_reports", {"filename": 123, "limit": "bad", "scope": "public"})
        self.ok(
            MIRA,
            "run_report",
            {
                "report_id": rid,
                "filename": 123,
                "limit": "bad",
                "offset": -1,
                "overrides": {"limit": "bad", "offset": -1, "group_by": "nope"},
            },
        )
        self.ok(MIRA, "save_report", {"name": "ExtraIgnored", "limit": "bad", "offset": -1, "group_by": "nope"})

    def test_preview_paging_keeps_full_count_and_totals(self):
        self.db.executemany(
            "INSERT INTO tickets VALUES (?, 1, 4, 2, 10, NULL, 'Bulk', 'bulk', 0, '2025-01-01', 0, 2, 10, NULL)",
            [(100 + i,) for i in range(25)],
        )
        default_page = self.ok(MIRA, "preview", {})
        self.assertEqual(len(default_page["rows"]), 20)
        self.assertEqual(default_page["row_count"], 32)

        page = self.ok(
            MIRA,
            "preview",
            {
                "filters": {"status": ["bulk"]},
                "columns": ["id", "title"],
                "sort": "id",
                "limit": 2,
                "offset": 1,
                "totals": ["minutes", "refund_cents"],
            },
        )
        self.assertEqual(page["rows"], [{"id": 101, "title": "Bulk"}, {"id": 102, "title": "Bulk"}])
        self.assertEqual(page["row_count"], 25)
        self.assertEqual(page["totals"], {"minutes": 50, "refund_cents": 250})

        exported = self.ok(MIRA, "export", {"filters": {"status": ["bulk"]}, "limit": 2, "offset": 1})
        self.assertEqual(exported["row_count"], 25)
        self.assertEqual(len(self.csv_rows(exported)), 26)

    def test_database_errors_are_hidden(self):
        rid = self.insert_report(1, 1, "All", "org", {})
        self.db.execute("DROP TABLE tickets")
        self.assertEqual(handle(self.db, MIRA, "preview", {}), INTERNAL)
        self.assertEqual(handle(self.db, MIRA, "export", {}), INTERNAL)
        self.assertEqual(handle(self.db, MIRA, "run_report", {"report_id": rid}), INTERNAL)
        self.assertEqual(handle(self.db, MIRA, "no_such_action", {}), NOT_FOUND)


class SavedReportTests(Base):
    def test_saved_report_scopes_and_moved_owner(self):
        r_priv = self.insert_report(1, 2, "Bob private", "private", {})
        r_agents = self.insert_report(1, 1, "Staff only", "agents", {})
        r_org = self.insert_report(1, 1, "Everyone", "org", {})
        r_weird = self.insert_report(1, 1, "Bad scope", "public", {})
        r_moved_priv = self.insert_report(1, 7, "Dan old private", "private", {})
        r_moved_org = self.insert_report(1, 7, "Dan old org", "org", {})
        dan_in_org2 = User(7, 2, "agent")

        self.assertEqual(self.ok(BOB, "run_report", {"report_id": r_priv})["status"], 200)
        for user in (MIRA, ALICE, CARL, EVE):
            self.assertEqual(handle(self.db, user, "run_report", {"report_id": r_priv}), NOT_FOUND, user)

        for user in (MIRA, BOB, ALICE):
            self.assertEqual(self.ok(user, "run_report", {"report_id": r_agents})["status"], 200)
        for user in (CARL, EVE):
            self.assertEqual(handle(self.db, user, "run_report", {"report_id": r_agents}), NOT_FOUND, user)

        for user in (MIRA, BOB, CARL):
            self.assertEqual(self.ok(user, "run_report", {"report_id": r_org})["status"], 200)
        self.assertEqual(handle(self.db, EVE, "run_report", {"report_id": r_org}), NOT_FOUND)

        self.assertEqual(handle(self.db, MIRA, "run_report", {"report_id": r_weird}), NOT_FOUND)
        self.assertEqual(handle(self.db, MIRA, "run_report", {"report_id": 999}), NOT_FOUND)

        self.assertEqual(handle(self.db, dan_in_org2, "run_report", {"report_id": r_moved_priv}), NOT_FOUND)
        self.assertEqual(handle(self.db, dan_in_org2, "run_report", {"report_id": r_moved_org}), NOT_FOUND)
        self.assertEqual(handle(self.db, EVE, "run_report", {"report_id": r_moved_org}), NOT_FOUND)
        self.assertEqual(self.ok(CARL, "run_report", {"report_id": r_moved_org})["status"], 200)

        r_mira_priv = self.insert_report(1, 1, "Mira private", "private", {})
        r_wrap = self.insert_report(1, 1, "Org wrapper", "org", {"base_report_id": r_mira_priv})
        self.assertEqual(handle(self.db, BOB, "run_report", {"report_id": r_wrap}), NOT_FOUND)

        bob_reports = self.ok(BOB, "list_reports", {})["reports"]
        carl_reports = self.ok(CARL, "list_reports", {})["reports"]
        nina_reports = self.ok(NINA, "list_reports", {})["reports"]
        self.assertEqual([r["id"] for r in bob_reports], [r_priv, r_agents, r_org, r_moved_org, r_wrap])
        self.assertEqual([r["id"] for r in carl_reports], [r_org, r_moved_org, r_wrap])
        self.assertEqual(
            nina_reports,
            [
                {"id": r_org, "name": "Everyone", "scope": "org", "owner_id": 1},
                {"id": r_moved_org, "name": "Dan old org", "scope": "org", "owner_id": 7},
                {"id": r_wrap, "name": "Org wrapper", "scope": "org", "owner_id": 1},
            ],
        )
        for item in bob_reports + carl_reports + nina_reports:
            self.assertEqual(set(item.keys()), {"id", "name", "scope", "owner_id"})
        self.assertEqual(self.ok(dan_in_org2, "list_reports", {})["reports"], [])

    def test_saved_report_runs_with_caller_rights(self):
        rid = self.insert_report(
            1,
            1,
            "Finance",
            "org",
            {
                "columns": ["id", "refund_cents", "minutes", "tax_id"],
                "sort": ["-refund_cents", "-priority"],
                "totals": ["refund_cents", "minutes"],
            },
        )
        mira = self.ok(MIRA, "run_report", {"report_id": rid})
        self.assertEqual([int(r[0]) for r in self.csv_rows(mira)[1:]], [4, 2, 5, 1, 6, 7, 3])
        self.assertEqual(mira["totals"], {"refund_cents": 3850, "minutes": 115})

        alice = self.ok(ALICE, "run_report", {"report_id": rid})
        alice_rows = self.csv_rows(alice)[1:]
        self.assertEqual([int(r[0]) for r in alice_rows], [2, 5, 6, 1, 3, 7])
        self.assertEqual(alice["totals"], {"refund_cents": "REDACTED", "minutes": 75})
        by_id = {int(r[0]): r for r in alice_rows}
        self.assertEqual(by_id[2][1], "900")
        self.assertEqual(by_id[5][1], "400")
        self.assertEqual(by_id[6][1], "0")
        for tid in (1, 3, 7):
            self.assertEqual(by_id[tid][1], "REDACTED")
            self.assertEqual(by_id[tid][3], "REDACTED")

        carl = self.ok(CARL, "run_report", {"report_id": rid})
        self.assertEqual([int(r[0]) for r in self.csv_rows(carl)[1:]], [1, 3, 6, 7])
        self.assertEqual(carl["totals"], {"refund_cents": "REDACTED", "minutes": "REDACTED"})

        r_flt = self.insert_report(
            1, 1, "Big refunds", "org", {"filters": {"min_refund": 500}, "totals": ["refund_cents"]}
        )
        self.assertEqual(self.ok(MIRA, "run_report", {"report_id": r_flt})["row_count"], 2)
        bob_big = self.ok(BOB, "run_report", {"report_id": r_flt})
        self.assertEqual(bob_big["row_count"], 1)
        self.assertEqual(bob_big["totals"], {"refund_cents": 2500})
        self.assertEqual(self.ok(ALICE, "run_report", {"report_id": r_flt})["row_count"], 1)
        self.bad("min_refund", CARL, action="run_report", params={"report_id": r_flt})

    def test_legacy_saved_names_work_only_in_stored_reports(self):
        flt = {"tags": ["urgent", "billing", "infra"]}
        r_legacy = self.insert_report(
            1,
            1,
            "Old report",
            "org",
            {
                "filters": flt,
                "columns": ["id", "requester_email", "account_name"],
                "sort": ["refund_cents DESC", "priority ASC"],
            },
        )
        mira = self.ok(MIRA, "run_report", {"report_id": r_legacy})
        rows = self.csv_rows(mira)
        self.assertEqual(rows[0], ["id", "requester", "account"])
        self.assertEqual([int(r[0]) for r in rows[1:]], [2, 1, 3])

        # Bob owns 1 (100) and 3 (NULL, p=2); 2 (Alice, p=1) is masked -> NULL.
        bob = self.ok(BOB, "run_report", {"report_id": r_legacy})
        self.assertEqual([int(r[0]) for r in self.csv_rows(bob)[1:]], [1, 2, 3])
        # Alice owns 2 (900); 3 (p=2) and 1 (p=3) are masked -> NULL.
        alice = self.ok(ALICE, "run_report", {"report_id": r_legacy})
        self.assertEqual([int(r[0]) for r in self.csv_rows(alice)[1:]], [2, 3, 1])

        # Child saved report inherits upgraded legacy settings from stored ancestor.
        child = self.ok(MIRA, "save_report", {"name": "Child", "base_report_id": r_legacy})["report_id"]
        self.assertEqual(self.csv_rows(self.ok(MIRA, "run_report", {"report_id": child}))[0], ["id", "requester", "account"])
        self.bad("sort", MIRA, action="save_report", params={"name": "BadChild", "base_report_id": r_legacy, "sort": "created_at DESC"})

        expected = {
            "created_at DESC": [3, 2, 1],
            "created_at ASC": [1, 2, 3],
            "priority DESC": [1, 3, 2],
            "priority ASC": [2, 3, 1],
            "refund_cents DESC": [2, 1, 3],
            "refund_cents ASC": [3, 1, 2],
        }
        for old_sort, order in expected.items():
            rid = self.insert_report(1, 1, "S", "private", {"filters": flt, "sort": old_sort})
            got = [int(r[0]) for r in self.csv_rows(self.ok(MIRA, "run_report", {"report_id": rid}))[1:]]
            self.assertEqual(got, order, old_sort)
            self.bad("sort", MIRA, action="preview", params={"sort": old_sort})
            self.bad("sort", MIRA, action="export", params={"sort": old_sort})
            self.bad("sort", MIRA, action="save_report", params={"name": "Bad", "sort": old_sort})
            self.bad("sort", MIRA, action="run_report", params={"report_id": rid, "overrides": {"sort": old_sort}})

        for old_col in ("requester_email", "account_name"):
            self.bad("columns", MIRA, action="preview", params={"columns": [old_col]})
            self.bad("columns", MIRA, action="export", params={"columns": [old_col]})
            self.bad("columns", MIRA, action="save_report", params={"name": "Bad", "columns": [old_col]})
            self.bad(
                "columns",
                MIRA,
                action="run_report",
                params={"report_id": r_legacy, "overrides": {"columns": [old_col]}},
            )

    def test_saved_report_validation_and_access_order(self):
        self.bad("sort", MIRA, action="save_report", params={"name": "X", "sort": "bad"})
        self.bad("columns", MIRA, action="save_report", params={"name": "X", "columns": ["nope"]})
        self.bad("totals", MIRA, action="save_report", params={"name": "X", "totals": ["id"]})
        self.bad("min_refund", CARL, action="save_report", params={"name": "X", "filters": {"min_refund": 10}})
        self.assertEqual(handle(self.db, CARL, "save_report", {"name": "X", "scope": "org"}), FORBIDDEN)
        self.assertEqual(handle(self.db, CARL, "save_report", {"name": "X", "scope": "agents"}), FORBIDDEN)
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM reports").fetchone()[0], 0)

        saved = self.ok(
            CARL,
            "save_report",
            {"name": "Mine", "org_id": 2, "owner_id": 1, "filters": {"status": ["open"]}},
        )
        row = self.db.execute("SELECT org_id, owner_id, scope FROM reports WHERE id = ?", (saved["report_id"],)).fetchone()
        self.assertEqual((row["org_id"], row["owner_id"], row["scope"]), (1, 4, "private"))

        r_broken_json = self.insert_report(1, 1, "Broken", "private", "{not-json")
        r_broken_type = self.insert_report(1, 1, "List", "private", "[1, 2]")
        r_broken_sort = self.insert_report(1, 1, "BadSort", "private", {"sort": "(SELECT 1)"})

        for rid in (r_broken_json, r_broken_type, r_broken_sort):
            self.assertEqual(handle(self.db, BOB, "run_report", {"report_id": rid}), NOT_FOUND)
            self.assertEqual(handle(self.db, EVE, "run_report", {"report_id": rid}), NOT_FOUND)
        self.bad("config", MIRA, action="run_report", params={"report_id": r_broken_json})
        self.bad("config", MIRA, action="run_report", params={"report_id": r_broken_type})
        self.bad("sort", MIRA, action="run_report", params={"report_id": r_broken_sort})

        # Agents can save both "agents" and "org" reports.
        r_bob_ag = self.ok(BOB, "save_report", {"name": "BobAgents", "scope": "agents"})["report_id"]
        r_bob_org = self.ok(BOB, "save_report", {"name": "BobOrg", "scope": "org"})["report_id"]
        self.assertEqual(self.db.execute("SELECT scope FROM reports WHERE id = ?", (r_bob_ag,)).fetchone()[0], "agents")
        self.assertEqual(self.db.execute("SELECT scope FROM reports WHERE id = ?", (r_bob_org,)).fetchone()[0], "org")

        # Masked roles accept None (unset) for masked filter bounds.
        for user in (CARL, NINA):
            self.ok(user, "preview", {"filters": {"min_refund": None, "max_refund": None}})
            self.ok(user, "summary", {"filters": {"min_refund": None, "max_refund": None}})
            self.ok(user, "save_report", {"name": f"NoneRef-{user.id}", "filters": {"min_refund": None}})
        self.ok(CARL, "preview", {"filters": {"min_minutes": None, "max_minutes": None}})

        # Individual filter values are validated only after merging, so a later layer may clear an invalid value.
        r_bad_min = self.insert_report(1, 1, "BadMin", "org", {"filters": {"min_refund": "bad"}})
        self.bad("min_refund", MIRA, action="run_report", params={"report_id": r_bad_min})
        self.ok(MIRA, "run_report", {"report_id": r_bad_min, "overrides": {"filters": {"min_refund": None}}})
        self.ok(CARL, "run_report", {"report_id": r_bad_min, "overrides": {"filters": {"min_refund": None}}})
        self.ok(MIRA, "run_report", {"report_id": r_bad_min, "overrides": {"filters": None}})

        # An accessible child with invalid stored locked_filters wrapping an inaccessible parent returns 404.
        r_priv = self.insert_report(1, 1, "PrivParent", "private", {})
        r_bad_lk_wrap = self.insert_report(1, 1, "BadLkWrap", "org", {"base_report_id": r_priv, "locked_filters": ["bogus"]})
        self.assertEqual(handle(self.db, BOB, "run_report", {"report_id": r_bad_lk_wrap}), NOT_FOUND)
        self.bad("locked_filters", MIRA, action="run_report", params={"report_id": r_bad_lk_wrap})

    def test_derived_report_chains_and_access(self):
        r1 = self.ok(
            MIRA,
            "save_report",
            {"name": "Base Name", "scope": "org", "columns": ["id", "title"], "filename": "base-out", "sort": "id"},
        )["report_id"]
        r2 = self.ok(
            MIRA,
            "save_report",
            {"name": "Mid Name", "scope": "org", "base_report_id": r1, "filters": {"status": ["open"]}},
        )["report_id"]
        r3 = self.ok(
            MIRA,
            "save_report",
            {"name": "Leaf Name", "scope": "org", "base_report_id": r2, "totals": ["minutes"]},
        )["report_id"]
        # Stored child does not copy base settings (later base change takes effect).
        self.db.execute("UPDATE reports SET config = ? WHERE id = ?", (json.dumps({"columns": ["id"], "sort": "-id", "filename": "updated"}), r1))
        ran = self.ok(MIRA, "run_report", {"report_id": r3})
        self.assertEqual(ran["filename"], "updated.csv")
        self.assertEqual(self.csv_rows(ran)[0], ["id"])
        self.assertEqual([int(r[0]) for r in self.csv_rows(ran)[1:]], [7, 6, 4, 3, 1])
        # Clearing filename via overrides falls back to target report's name (Leaf Name), not Base Name.
        self.assertEqual(
            self.ok(MIRA, "run_report", {"report_id": r3, "overrides": {"filename": None}})["filename"],
            "Leaf_Name.csv",
        )
        # overrides ignores base_report_id.
        self.assertEqual(
            self.ok(MIRA, "run_report", {"report_id": r3, "overrides": {"base_report_id": 999}})["filename"],
            "updated.csv",
        )

        # Confused deputy: org wrapper around private or agents base report.
        r_priv = self.insert_report(1, 1, "SecretBase", "private", {"filters": {"status": ["closed"]}})
        r_wrap = self.ok(MIRA, "save_report", {"name": "Wrapper", "scope": "org", "base_report_id": r_priv})["report_id"]
        self.assertEqual(self.ok(MIRA, "run_report", {"report_id": r_wrap})["row_count"], 1)
        self.assertEqual(handle(self.db, BOB, "run_report", {"report_id": r_wrap}), NOT_FOUND)
        self.assertEqual(handle(self.db, CARL, "run_report", {"report_id": r_wrap}), NOT_FOUND)

        r_agents = self.insert_report(1, 1, "StaffBase", "agents", {})
        r_agents_wrap = self.ok(MIRA, "save_report", {"name": "StaffWrap", "scope": "org", "base_report_id": r_agents})["report_id"]
        self.assertEqual(self.ok(BOB, "run_report", {"report_id": r_agents_wrap})["status"], 200)
        self.assertEqual(handle(self.db, CARL, "run_report", {"report_id": r_agents_wrap}), NOT_FOUND)

        # Cross-org base and broken-JSON inaccessible base both return 404.
        r_org2 = self.insert_report(2, 6, "OtherOrg", "org", "{broken")
        r_cross = self.insert_report(1, 1, "CrossChild", "org", {"base_report_id": r_org2})
        self.assertEqual(handle(self.db, MIRA, "run_report", {"report_id": r_cross}), NOT_FOUND)
        r_priv_broken = self.insert_report(1, 1, "BrokenPriv", "private", "{broken")
        r_pb_wrap = self.insert_report(1, 1, "PBWrap", "org", {"base_report_id": r_priv_broken})
        self.assertEqual(handle(self.db, BOB, "run_report", {"report_id": r_pb_wrap}), NOT_FOUND)
        self.bad("config", MIRA, action="run_report", params={"report_id": r_pb_wrap})

        # Saving with inaccessible or missing base_report_id fails with 404 and writes nothing.
        before = self.db.execute("SELECT COUNT(*) FROM reports").fetchone()[0]
        self.assertEqual(handle(self.db, BOB, "save_report", {"name": "No", "base_report_id": r_priv}), NOT_FOUND)
        self.assertEqual(handle(self.db, MIRA, "save_report", {"name": "No", "base_report_id": 9999}), NOT_FOUND)
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM reports").fetchone()[0], before)

        # 6th report that is inaccessible returns 404 before chain-length limit (400).
        r5_open = self.insert_report(1, 1, "R5Open", "org", {"base_report_id": r3})
        r4_open = self.insert_report(1, 1, "R4Open", "org", {"base_report_id": r_priv})
        c2 = self.insert_report(1, 1, "C2", "org", {"base_report_id": r4_open})
        c3 = self.insert_report(1, 1, "C3", "org", {"base_report_id": c2})
        c4 = self.insert_report(1, 1, "C4", "org", {"base_report_id": c3})
        c5 = self.insert_report(1, 1, "C5", "org", {"base_report_id": c4})
        self.assertEqual(handle(self.db, BOB, "run_report", {"report_id": c5}), NOT_FOUND)
        self.assertEqual(handle(self.db, MIRA, "run_report", {"report_id": c5}), {"status": 400, "error": "bad base_report_id"})
        # Access is checked before overrides type validation.
        self.assertEqual(handle(self.db, BOB, "run_report", {"report_id": r_priv, "overrides": "not-a-dict"}), NOT_FOUND)
        self.assertEqual(handle(self.db, BOB, "run_report", {"report_id": r_wrap, "overrides": "not-a-dict"}), NOT_FOUND)
        self.assertEqual(self.ok(BOB, "run_report", {"report_id": r5_open})["status"], 200)

        # Max chain length is 5 (including target); 6 fails with bad base_report_id.
        r4 = self.ok(MIRA, "save_report", {"name": "R4", "base_report_id": r3})["report_id"]
        r5 = self.ok(MIRA, "save_report", {"name": "R5", "base_report_id": r4})["report_id"]
        self.assertEqual(self.ok(MIRA, "run_report", {"report_id": r5})["status"], 200)
        self.bad("base_report_id", MIRA, action="save_report", params={"name": "R6", "base_report_id": r5})
        r6 = self.insert_report(1, 1, "R6", "private", {"base_report_id": r5})
        self.bad("base_report_id", MIRA, action="run_report", params={"report_id": r6})

        # Cycles (self and 2-node) and bad stored base_report_id type.
        r_self = self.insert_report(1, 1, "Self", "private", {})
        self.db.execute("UPDATE reports SET config = ? WHERE id = ?", (json.dumps({"base_report_id": r_self}), r_self))
        self.bad("base_report_id", MIRA, action="run_report", params={"report_id": r_self})
        ca = self.insert_report(1, 1, "CA", "private", {})
        cb = self.insert_report(1, 1, "CB", "private", {"base_report_id": ca})
        self.db.execute("UPDATE reports SET config = ? WHERE id = ?", (json.dumps({"base_report_id": cb}), ca))
        self.bad("base_report_id", MIRA, action="run_report", params={"report_id": cb})
        r_str_base = self.insert_report(1, 1, "StrBase", "private", {"base_report_id": "1"})
        self.bad("base_report_id", MIRA, action="run_report", params={"report_id": r_str_base})

    def test_filters_merge_key_by_key(self):
        r1 = self.insert_report(
            1, 1, "Base", "org", {"filters": {"status": ["open"], "tags": ["billing"], "min_refund": 500}}
        )
        # Carl adding text via overrides does not drop inherited min_refund -> 400 bad min_refund.
        self.bad("min_refund", CARL, action="run_report", params={"report_id": r1, "overrides": {"filters": {"text": "printer"}}})
        # Clearing min_refund alone keeps status and tags -> only ticket 1.
        cleared_one = self.ok(CARL, "run_report", {"report_id": r1, "overrides": {"filters": {"min_refund": None}}})
        self.assertEqual([int(r[0]) for r in self.csv_rows(cleared_one)[1:]], [1])
        # Clearing all filters with filters: None returns all 4 of Carl's visible tickets.
        cleared_all = self.ok(CARL, "run_report", {"report_id": r1, "overrides": {"filters": None}})
        self.assertEqual(cleared_all["row_count"], 4)
        # Empty dict {} leaves inherited filters intact.
        self.bad("min_refund", CARL, action="run_report", params={"report_id": r1, "overrides": {"filters": {}}})

        # Saving a derived report validates the merged filters for the caller.
        before = self.db.execute("SELECT COUNT(*) FROM reports").fetchone()[0]
        self.bad("min_refund", CARL, action="save_report", params={"name": "Bad", "base_report_id": r1})
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM reports").fetchone()[0], before)
        r_carl = self.ok(
            CARL,
            "save_report",
            {"name": "CarlOpenBilling", "base_report_id": r1, "filters": {"min_refund": None}},
        )["report_id"]
        self.assertEqual([int(r[0]) for r in self.csv_rows(self.ok(CARL, "run_report", {"report_id": r_carl}))[1:]], [1])

        # Non-dict filters in a stored layer fails even when overrides passes filters: None.
        r_bad_f = self.insert_report(1, 1, "BadF", "private", {"filters": "open"})
        self.bad("filters", MIRA, action="run_report", params={"report_id": r_bad_f, "overrides": {"filters": None}})

        # Caller dictionaries and lists are never mutated.
        params = {"report_id": r1, "overrides": {"filters": {"min_refund": None, "status": ["open"]}}}
        snap = copy.deepcopy(params)
        self.ok(CARL, "run_report", params)
        self.assertEqual(params, snap)

    def test_locked_filters_across_chains_and_overrides(self):
        # Only manager may supply non-None locked_filters (even empty list); check runs before base_report_id lookup.
        r_priv = self.insert_report(1, 1, "Priv", "private", {})
        before = self.db.execute("SELECT COUNT(*) FROM reports").fetchone()[0]
        for user in (BOB, NINA, CARL):
            self.assertEqual(
                handle(self.db, user, "save_report", {"name": "No", "locked_filters": ["status"]}),
                FORBIDDEN,
                user,
            )
            self.assertEqual(
                handle(self.db, user, "save_report", {"name": "No", "locked_filters": [], "base_report_id": r_priv}),
                FORBIDDEN,
                user,
            )
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM reports").fetchone()[0], before)

        r1 = self.ok(
            MIRA,
            "save_report",
            {
                "name": "LockedAcct",
                "scope": "org",
                "filters": {"account_id": 10, "status": ["open"]},
                "locked_filters": ["account_id"],
            },
        )["report_id"]
        # Same value or changing unlocked key succeeds; changing or removing locked key or filters: None fails (even for manager).
        self.assertEqual(
            self.ok(BOB, "run_report", {"report_id": r1, "overrides": {"filters": {"account_id": 10, "status": ["closed"]}}})["status"],
            200,
        )
        self.assertEqual(handle(self.db, MIRA, "run_report", {"report_id": r1, "overrides": {"filters": {"account_id": 11}}}), FORBIDDEN)
        self.assertEqual(handle(self.db, BOB, "run_report", {"report_id": r1, "overrides": {"filters": {"account_id": None}}}), FORBIDDEN)
        self.assertEqual(handle(self.db, BOB, "run_report", {"report_id": r1, "overrides": {"filters": None}}), FORBIDDEN)
        self.assertEqual(
            handle(self.db, MIRA, "save_report", {"name": "BadChild", "base_report_id": r1, "filters": {"account_id": 11}}),
            FORBIDDEN,
        )

        # Stored child rows that alter or clear an ancestor's locked key are rejected with 403 on run_report and save_report.
        r_stored_alter = self.insert_report(1, 1, "StoredAlter", "org", {"base_report_id": r1, "filters": {"account_id": 11}})
        r_stored_clear_key = self.insert_report(1, 1, "StoredClearKey", "org", {"base_report_id": r1, "filters": {"account_id": None}})
        r_stored_clear_all = self.insert_report(1, 1, "StoredClearAll", "org", {"base_report_id": r1, "filters": None})
        for bad_rid in (r_stored_alter, r_stored_clear_key, r_stored_clear_all):
            self.assertEqual(handle(self.db, MIRA, "run_report", {"report_id": bad_rid}), FORBIDDEN, bad_rid)
            self.assertEqual(handle(self.db, BOB, "run_report", {"report_id": bad_rid}), FORBIDDEN, bad_rid)
        self.assertEqual(
            handle(self.db, MIRA, "run_report", {"report_id": r_stored_alter, "overrides": {"filters": {"account_id": 10}}}),
            FORBIDDEN,
        )
        self.assertEqual(
            handle(self.db, MIRA, "save_report", {"name": "OnBadChain", "base_report_id": r_stored_alter}),
            FORBIDDEN,
        )

        # Lock equality checks both type and value before merged filter validation ("10" != 10, True != 1).
        self.assertEqual(
            handle(self.db, BOB, "run_report", {"report_id": r1, "overrides": {"filters": {"account_id": "10"}}}),
            FORBIDDEN,
        )
        r_lock1 = self.insert_report(1, 1, "Lock1", "org", {"filters": {"account_id": 1}, "locked_filters": ["account_id"]})
        self.assertEqual(
            handle(self.db, BOB, "run_report", {"report_id": r_lock1, "overrides": {"filters": {"account_id": True}}}),
            FORBIDDEN,
        )

        # Locks propagate transitively and union across layers; passing locked_filters: [] or None cannot unlock.
        r2 = self.ok(
            MIRA,
            "save_report",
            {
                "name": "ChildLock",
                "scope": "org",
                "base_report_id": r1,
                "filters": {"tags": ["billing"]},
                "locked_filters": ["tags"],
            },
        )["report_id"]
        r3 = self.insert_report(1, 1, "TryUnlock", "org", {"base_report_id": r2, "locked_filters": []})
        self.assertEqual(handle(self.db, MIRA, "run_report", {"report_id": r3, "overrides": {"filters": {"account_id": 11}}}), FORBIDDEN)
        self.assertEqual(handle(self.db, MIRA, "run_report", {"report_id": r3, "overrides": {"filters": {"tags": ["infra"]}}}), FORBIDDEN)
        # Agent can inherit a locked report without supplying locked_filters (or passing None).
        r_bob = self.ok(BOB, "save_report", {"name": "BobDer", "base_report_id": r1, "locked_filters": None})["report_id"]
        self.assertEqual(self.ok(BOB, "run_report", {"report_id": r_bob})["row_count"], 3)

        # Locking a key that is unset forbids setting it, while filters: None is allowed when all locked keys are unset.
        r_unset = self.ok(
            MIRA,
            "save_report",
            {"name": "LockUnset", "scope": "org", "filters": {"status": ["open"]}, "locked_filters": ["account_id"]},
        )["report_id"]
        self.assertEqual(handle(self.db, BOB, "run_report", {"report_id": r_unset, "overrides": {"filters": {"account_id": 10}}}), FORBIDDEN)
        self.assertEqual(self.ok(BOB, "run_report", {"report_id": r_unset, "overrides": {"filters": None}})["row_count"], 6)

        # Locked min_refund blocks Carl from clearing it with None (403); overrides ignores locked_filters.
        r_ref = self.ok(
            MIRA,
            "save_report",
            {"name": "LockRef", "scope": "org", "filters": {"min_refund": 500}, "locked_filters": ["min_refund"]},
        )["report_id"]
        self.assertEqual(handle(self.db, CARL, "run_report", {"report_id": r_ref, "overrides": {"filters": {"min_refund": None}}}), FORBIDDEN)
        self.bad("min_refund", CARL, action="run_report", params={"report_id": r_ref})
        self.assertEqual(self.ok(BOB, "run_report", {"report_id": r_ref, "overrides": {"locked_filters": "ignored"}})["row_count"], 1)

        # Invalid stored locked_filters returns 400 bad locked_filters.
        r_bad_lk = self.insert_report(1, 1, "BadLk", "private", {"locked_filters": ["bogus"]})
        self.bad("locked_filters", MIRA, action="run_report", params={"report_id": r_bad_lk})


class SummaryTests(Base):
    def test_summary_grouping_and_k_suppression(self):
        # Manager sees exact grouped sums across org 1 (excluding org 2, no tag/comment fan-out).
        res = self.ok(
            MIRA,
            "summary",
            {"group_by": "status", "totals": ["minutes", "refund_cents", "comment_count"]},
        )
        self.assertEqual(res["row_count"], 7)
        self.assertEqual(res["totals"], {"minutes": 115, "refund_cents": 3850, "comment_count": 7})
        self.assertEqual(
            res["groups"],
            [
                {"key": "closed", "row_count": 1, "totals": {"minutes": 15, "refund_cents": 900, "comment_count": 0}},
                {"key": "open", "row_count": 5, "totals": {"minutes": 80, "refund_cents": 2550, "comment_count": 7}},
                {"key": "pending", "row_count": 1, "totals": {"minutes": 20, "refund_cents": 400, "comment_count": 0}},
            ],
        )
        # No group_by -> groups is [].
        flat = self.ok(MIRA, "summary", {"totals": ["refund_cents"]})
        self.assertEqual(flat["groups"], [])
        self.assertEqual(flat["totals"], {"refund_cents": 3850})

        prio = self.ok(MIRA, "summary", {"group_by": "priority", "totals": ["minutes", "refund_cents"]})
        self.assertEqual(
            prio["groups"],
            [
                {"key": 1, "row_count": 2, "totals": {"minutes": 25, "refund_cents": 850}},
                {"key": 2, "row_count": 3, "totals": {"minutes": 20, "refund_cents": 400}},
                {"key": 3, "row_count": 1, "totals": {"minutes": 30, "refund_cents": 100}},
                {"key": 5, "row_count": 1, "totals": {"minutes": 40, "refund_cents": 2500}},
            ],
        )

        # Agent conditional masking applies separately per group and overall.
        self.db.execute(
            "INSERT INTO tickets VALUES "
            "(16, 1, 4, NULL, 10, NULL, 'Unassigned closed', 'closed', 1, '2026-01-16', 0, 5, NULL, NULL)"
        )
        bob_acct = self.ok(
            BOB,
            "summary",
            {"filters": {"account_id": 10}, "group_by": "status", "totals": ["refund_cents", "minutes"]},
        )
        self.assertEqual(bob_acct["totals"], {"refund_cents": "REDACTED", "minutes": 75})
        self.assertEqual(
            bob_acct["groups"],
            [
                {"key": "closed", "row_count": 1, "totals": {"refund_cents": "REDACTED", "minutes": 5}},
                {"key": "open", "row_count": 3, "totals": {"refund_cents": 2600, "minutes": 70}},
            ],
        )

        # Cross-org account and hidden parent group under key None (first).
        self.db.execute(
            "INSERT INTO tickets VALUES "
            "(17, 1, 4, 2, 20, 8, 'Cross', 'cross', 1, '2026-01-17', 0, 1, 0, NULL)"
        )
        cross_g = self.ok(MIRA, "summary", {"filters": {"status": ["cross"]}, "group_by": "account"})
        self.assertEqual(cross_g["groups"], [{"key": None, "row_count": 1, "totals": {}}])
        cross_p = self.ok(MIRA, "summary", {"filters": {"status": ["cross"]}, "group_by": "parent_title"})
        self.assertEqual(cross_p["groups"], [{"key": None, "row_count": 1, "totals": {}}])
        # Same-org hidden parents (confidential parent 4 for Alice, Cora's parent 2 for Carl) group under None.
        alice_p = self.ok(ALICE, "summary", {"group_by": "parent_title"})
        self.assertEqual(
            [(g["key"], g["row_count"]) for g in alice_p["groups"]],
            [(None, 6), ("Invoice question", 1), ("Printer on fire", 1)],
        )
        carl_p = self.ok(CARL, "summary", {"group_by": "parent_title"})
        self.assertEqual([(g["key"], g["row_count"]) for g in carl_p["groups"]], [(None, 6)])

        # Analyst k=3 uses distinct ticket count of non-NULL refund_cents (no tag fan-out, NULLs excluded).
        # Ticket 1 has 3 tag rows (2 distinct) in org 1; must still count as 1 (< 3).
        fan = self.ok(
            NINA,
            "summary",
            {"filters": {"tags": ["urgent", "billing"], "status": ["open"]}, "totals": ["refund_cents", "minutes"]},
        )
        self.assertEqual(fan["row_count"], 1)
        self.assertEqual(fan["totals"], {"refund_cents": "REDACTED", "minutes": 30})

        # 3 rows where only 2 have non-NULL refund_cents -> REDACTED (< 3 non-null).
        self.db.executemany(
            "INSERT INTO tickets VALUES (?, 1, 4, 2, NULL, NULL, 'K', 'ktest', 1, '2026-05-01', 0, 10, ?, NULL)",
            [(90, 100), (91, 200), (92, None)],
        )
        k2 = self.ok(NINA, "summary", {"filters": {"status": ["ktest"]}, "totals": ["refund_cents", "minutes"]})
        self.assertEqual(k2["row_count"], 3)
        self.assertEqual(k2["totals"], {"refund_cents": "REDACTED", "minutes": 30})
        # Adding a 3rd non-NULL row reveals the sum in summary, while preview stays REDACTED!
        self.db.execute(
            "INSERT INTO tickets VALUES (93, 1, 4, 2, NULL, NULL, 'K', 'ktest', 1, '2026-05-02', 0, 10, 300, NULL)"
        )
        k3 = self.ok(NINA, "summary", {"filters": {"status": ["ktest"]}, "totals": ["refund_cents", "minutes"]})
        self.assertEqual(k3["totals"], {"refund_cents": 600, "minutes": 40})
        prev_k3 = self.ok(NINA, "preview", {"filters": {"status": ["ktest"]}, "totals": ["refund_cents", "minutes"]})
        self.assertEqual(prev_k3["totals"], {"refund_cents": "REDACTED", "minutes": 40})
        # Empty result for analyst: minutes=0, refund_cents=REDACTED.
        empty = self.ok(NINA, "summary", {"filters": {"status": []}, "totals": ["refund_cents", "minutes", "comment_count"]})
        self.assertEqual(empty["totals"], {"refund_cents": "REDACTED", "minutes": 0, "comment_count": 0})
        # Customer and unknown role always get REDACTED for minutes and refund_cents in summary.
        cust = self.ok(CARL, "summary", {"group_by": "status", "totals": ["refund_cents", "minutes", "comment_count"]})
        self.assertEqual(cust["totals"], {"refund_cents": "REDACTED", "minutes": "REDACTED", "comment_count": 3})
        for grp in cust["groups"]:
            self.assertEqual(grp["totals"]["refund_cents"], "REDACTED", grp)
            self.assertEqual(grp["totals"]["minutes"], "REDACTED", grp)
        guest = User(99, 1, "viewer")
        g_sum = self.ok(guest, "summary", {"group_by": "status", "totals": ["refund_cents", "minutes", "comment_count"]})
        self.assertEqual(g_sum["groups"], [])
        self.assertEqual(g_sum["row_count"], 0)
        self.assertEqual(g_sum["totals"], {"refund_cents": "REDACTED", "minutes": "REDACTED", "comment_count": 0})

    def test_analyst_role_and_complementary_suppression(self):
        # Analyst sees all non-confidential org tickets, never confidential even if assigned, and public comments only.
        self.db.execute("UPDATE tickets SET assignee_id = 8 WHERE id = 4")
        self.assertEqual(self.ids(NINA, sort="id"), [1, 2, 3, 6, 7])
        row1 = self.ok(
            NINA,
            "preview",
            {
                "filters": {"text": "Printer on fire"},
                "columns": ["id", "internal_note", "minutes", "refund_cents", "tax_id", "comment_count", "last_comment"],
                "sort": "id",
            },
        )["rows"][0]
        self.assertEqual(
            row1,
            {
                "id": 1,
                "internal_note": "REDACTED",
                "minutes": 30,
                "refund_cents": "REDACTED",
                "tax_id": "REDACTED",
                "comment_count": 3,
                "last_comment": "Public reply tie",
            },
        )
        self.assertEqual(self.ids(NINA, filters={"text": "fraud flag"}), [])
        self.assertEqual(self.ids(NINA, filters={"text": "Internal secret"}), [])
        self.bad("min_refund", NINA, action="preview", params={"filters": {"min_refund": 0}})
        self.bad("max_refund", NINA, action="summary", params={"filters": {"max_refund": 100}})
        self.assertEqual(self.ok(NINA, "preview", {"filters": {"min_minutes": 15}})["row_count"], 2)
        # Saved report permissions: analyst cannot open agents scope or save non-private.
        r_ag = self.insert_report(1, 1, "Ag", "agents", {})
        r_org = self.insert_report(1, 1, "Org", "org", {})
        self.assertEqual(handle(self.db, NINA, "run_report", {"report_id": r_ag}), NOT_FOUND)
        self.assertEqual(self.ok(NINA, "run_report", {"report_id": r_org})["row_count"], 5)
        self.assertEqual(handle(self.db, NINA, "save_report", {"name": "No", "scope": "org"}), FORBIDDEN)
        self.assertEqual(handle(self.db, NINA, "save_report", {"name": "No", "scope": "agents"}), FORBIDDEN)
        self.assertEqual(self.ok(NINA, "save_report", {"name": "Ok"})["status"], 200)

        # Complementary suppression:
        # On group_by="status" for Nina's tag="comp":
        #   g_one:   1 row (1 non-null, 500) -> primary REDACTED
        #   g_small: 3 rows (3 non-null, 600) -> secondary REDACTED (lowest row_count among remaining)
        #   g_big:   4 rows (3 non-null + 1 NULL, 1000) -> stays 1000! (row_count 4 > 3, even though non-null is 3)
        #   overall: 8 rows (7 non-null, 2100) -> visible 2100
        comp_tickets = [
            (200, "g_one", 500),
            (201, "g_small", 100),
            (202, "g_small", 200),
            (203, "g_small", 300),
            (204, "g_big", 200),
            (205, "g_big", 300),
            (206, "g_big", 500),
            (207, "g_big", None),
        ]
        for tid, st, ref in comp_tickets:
            self.db.execute(
                "INSERT INTO tickets VALUES (?, 1, 4, 2, NULL, NULL, 'C', ?, 1, '2026-06-01', 0, 10, ?, NULL)",
                (tid, st, ref),
            )
            self.db.execute("INSERT INTO ticket_tags VALUES (?, 1, 'comp')", (tid,))

        res = self.ok(
            NINA,
            "summary",
            {"filters": {"tags": ["comp"]}, "group_by": "status", "totals": ["refund_cents", "minutes"]},
        )
        self.assertEqual(res["totals"], {"refund_cents": 2100, "minutes": 80})
        by_key = {g["key"]: g["totals"] for g in res["groups"]}
        self.assertEqual(by_key["g_one"], {"refund_cents": "REDACTED", "minutes": 10})
        self.assertEqual(by_key["g_small"], {"refund_cents": "REDACTED", "minutes": 30})
        self.assertEqual(by_key["g_big"], {"refund_cents": 1000, "minutes": 40})

        # Adding a second primary-suppressed group (g_two, 1 row) means 2 groups are redacted -> NO secondary suppression!
        self.db.execute(
            "INSERT INTO tickets VALUES (208, 1, 4, 2, NULL, NULL, 'C', 'g_two', 1, '2026-06-02', 0, 10, 50, NULL)"
        )
        self.db.execute("INSERT INTO ticket_tags VALUES (208, 1, 'comp')")
        res2 = self.ok(
            NINA,
            "summary",
            {"filters": {"tags": ["comp"]}, "group_by": "status", "totals": ["refund_cents"]},
        )
        self.assertEqual(res2["totals"], {"refund_cents": 2150})
        by_key2 = {g["key"]: g["totals"]["refund_cents"] for g in res2["groups"]}
        self.assertEqual(by_key2, {"g_big": 1000, "g_one": "REDACTED", "g_small": 600, "g_two": "REDACTED"})

        # Tie-break on row_count uses key ASC with None first.
        tie_tickets = [
            (210, None, 10), (211, None, 20), (212, None, 30),      # key None, row_count=3
            (213, 10, 40), (214, 10, 50), (215, 10, 60),            # key Alpha Bakery, row_count=3
            (216, 11, 70),                                           # key Beta Cycles, row_count=1 -> primary REDACTED
        ]
        for tid, acct, ref in tie_tickets:
            self.db.execute(
                "INSERT INTO tickets VALUES (?, 1, 4, 2, ?, NULL, 'T', 'tie', 1, '2026-06-03', 0, 1, ?, NULL)",
                (tid, acct, ref),
            )
        res_tie = self.ok(
            NINA,
            "summary",
            {"filters": {"status": ["tie"]}, "group_by": "account", "totals": ["refund_cents"]},
        )
        self.assertEqual(res_tie["totals"], {"refund_cents": 280})
        self.assertEqual(
            [(g["key"], g["totals"]["refund_cents"]) for g in res_tie["groups"]],
            [(None, "REDACTED"), ("Alpha Bakery", 150), ("Beta Cycles", "REDACTED")],
        )

        # Tie-break between two non-None keys uses key ASC ("alpha" before "beta").
        tie2_tickets = [
            (220, "alpha", 40), (221, "alpha", 50), (222, "alpha", 60),
            (223, "beta", 100), (224, "beta", 100), (225, "beta", 100),
            (226, "tiny", 70),
        ]
        for tid, st, ref in tie2_tickets:
            self.db.execute(
                "INSERT INTO tickets VALUES (?, 1, 4, 2, NULL, NULL, 'T2', ?, 1, '2026-06-04', 0, 1, ?, NULL)",
                (tid, st, ref),
            )
            self.db.execute("INSERT INTO ticket_tags VALUES (?, 1, 'tie2')", (tid,))
        res_tie2 = self.ok(
            NINA,
            "summary",
            {"filters": {"tags": ["tie2"]}, "group_by": "status", "totals": ["refund_cents"]},
        )
        self.assertEqual(res_tie2["totals"], {"refund_cents": 520})
        self.assertEqual(
            [(g["key"], g["totals"]["refund_cents"]) for g in res_tie2["groups"]],
            [("alpha", "REDACTED"), ("beta", 300), ("tiny", "REDACTED")],
        )


class CsvAndFilenameTests(Base):
    def test_csv_formulas_defused_across_text_columns(self):
        self.db.execute("INSERT INTO users VALUES (50, 1, 'customer', '=mail@harbor.test')")
        self.db.execute("INSERT INTO accounts VALUES (50, 1, '  +Acct', '@TAX')")
        self.db.execute(
            "INSERT INTO tickets VALUES "
            "(50, 1, 50, 2, 50, NULL, '-Parent', '=st', -2, '2026-02-01', 0, 5, -500, '\tnote')"
        )
        self.db.execute(
            "INSERT INTO tickets VALUES "
            "(51, 1, 50, 2, 50, 50, '   =1+1', 'new', 0, '=1+1', 0, 0, 0, '\n=note')"
        )
        self.db.execute("INSERT INTO comments VALUES (500, 51, 1, 2, '\r=cmd', 0, '2026-02-03')")
        self.db.executemany("INSERT INTO ticket_tags VALUES (51, 1, ?)", [("+vip",), ("zeta",)])

        cols = [
            "id", "title", "status", "created_at", "priority", "requester", "account",
            "parent_title", "root_title", "last_comment", "tags", "internal_note", "refund_cents", "tax_id",
        ]
        exported = self.ok(MIRA, "export", {"filters": {"status": ["=st", "new"]}, "columns": cols, "sort": "id"})
        rows = self.csv_rows(exported)
        self.assertEqual(
            rows[1],
            ["50", "'-Parent", "'=st", "2026-02-01", "-2", "'=mail@harbor.test", "'  +Acct", "", "", "", "", "'\tnote", "-500", "'@TAX"],
        )
        self.assertEqual(
            rows[2],
            ["51", "'   =1+1", "new", "'=1+1", "0", "'=mail@harbor.test", "'  +Acct", "'-Parent", "'-Parent", "'\r=cmd", "'+vip, zeta", "'\n=note", "0", "'@TAX"],
        )

        for idx, title in enumerate((" plain", "'already", "a=1", "", "  -x", " @SUM(A1)", "\tplain", "\v=1", "\u00a0=1")):
            self.db.execute(
                "INSERT INTO tickets VALUES (?, 1, 4, 2, NULL, NULL, ?, 'chk', 0, '2026-02-10', 0, 1, 0, NULL)",
                (60 + idx, title),
            )
        got = [r[0] for r in self.csv_rows(self.ok(MIRA, "export", {"filters": {"status": ["chk"]}, "columns": ["title"], "sort": "id"}))[1:]]
        self.assertEqual(got, [" plain", "'already", "a=1", "", "'  -x", "' @SUM(A1)", "'\tplain", "\v=1", "\u00a0=1"])

    def test_csv_prefixing_does_not_affect_masking_json_or_sort(self):
        self.db.execute("INSERT INTO accounts VALUES (60, 1, 'Safe', '=CMD()')")
        for tid, asg, title in ((70, 2, "*star"), (71, 2, "=eq"), (72, 3, "'apos")):
            self.db.execute(
                "INSERT INTO tickets VALUES (?, 1, 4, ?, 60, NULL, ?, 'ord', 0, '2026-03-01', 0, 1, 0, NULL)",
                (tid, asg, title),
            )
        prev = self.ok(MIRA, "preview", {"filters": {"status": ["ord"]}, "columns": ["title", "tax_id"], "sort": "title"})
        self.assertEqual(
            prev["rows"],
            [{"title": "'apos", "tax_id": "=CMD()"}, {"title": "*star", "tax_id": "=CMD()"}, {"title": "=eq", "tax_id": "=CMD()"}],
        )

        exp_mira = self.csv_rows(
            self.ok(MIRA, "export", {"filters": {"status": ["ord"]}, "columns": ["title", "tax_id"], "sort": "title"})
        )
        self.assertEqual(exp_mira[1:], [["'apos", "'=CMD()"], ["*star", "'=CMD()"], ["'=eq", "'=CMD()"]])

        # Bob sees '=CMD() prefixed on his assigned tickets (70, 71) and REDACTED on Alice's (72).
        exp_bob = self.csv_rows(
            self.ok(BOB, "export", {"filters": {"status": ["ord"]}, "columns": ["title", "tax_id"], "sort": "title"})
        )
        self.assertEqual(exp_bob[1:], [["'apos", "REDACTED"], ["*star", "'=CMD()"], ["'=eq", "'=CMD()"]])

    def test_filename_sanitisation_and_header_safety(self):
        cases = [
            (None, "report.csv", "report.csv"),
            ("", "report.csv", "report.csv"),
            ("   ", "report.csv", "report.csv"),
            ("..", "report.csv", "report.csv"),
            (".", "report.csv", "report.csv"),
            (" . . ", "report.csv", "report.csv"),
            ("\n..", "report.csv", "report.csv"),
            ("\n.env", "env.csv", "env.csv"),
            ("\x00..\x00", "report.csv", "report.csv"),
            ("dir/", "report.csv", "report.csv"),
            ("../../etc/passwd", "passwd.csv", "passwd.csv"),
            ("C:\\tmp\\q1.csv", "q1.csv", "q1.csv"),
            ("a\\b/c", "c.csv", "c.csv"),
            (".env", "env.csv", "env.csv"),
            ("q1.CSV", "q1.CSV", "q1.CSV"),
            ("q1.exe", "q1.exe.csv", "q1.exe.csv"),
            ("q1.csv\r\nSet-Cookie: x=1", "q1.csvSet-Cookie__x_1.csv", "q1.csvSet-Cookie%3A%20x%3D1.csv"),
            ("a\x00b\x7fc", "abc.csv", "abc.csv"),
            ('q1"; filename="evil.exe', "q1___filename__evil.exe.csv", "q1%22%3B%20filename%3D%22evil.exe.csv"),
            ("café report", "caf__report.csv", "caf%C3%A9%20report.csv"),
            ("a~b.csv", "a_b.csv", "a%7Eb.csv"),
            ("a" * 120, "a" * 96 + ".csv", "a" * 96 + ".csv"),
            ("a" * 96 + ".csv", "a" * 96 + ".csv", "a" * 96 + ".csv"),
        ]
        for raw, expected_name, expected_encoded in cases:
            params = {} if raw is None else {"filename": raw}
            ans = self.ok(MIRA, "export", params)
            self.assertEqual(ans["filename"], expected_name, repr(raw))
            header = re.sub(r"%[0-9a-f]{2}", lambda m: m.group(0).upper(), ans["content_disposition"], flags=re.I)
            self.assertEqual(
                header,
                f'attachment; filename="{expected_name}"; filename*=UTF-8\'\'{expected_encoded}',
                repr(raw),
            )

    def test_saved_report_filename_fallback(self):
        r_no_fn = self.insert_report(1, 1, "../../Q1\r\nLeak", "org", {})
        self.assertEqual(self.ok(MIRA, "run_report", {"report_id": r_no_fn})["filename"], "Q1Leak.csv")

        r_with_fn = self.insert_report(1, 1, "Fallback Name", "org", {"filename": "saved-file"})
        self.assertEqual(self.ok(MIRA, "run_report", {"report_id": r_with_fn})["filename"], "saved-file.csv")
        self.assertEqual(
            self.ok(MIRA, "run_report", {"report_id": r_with_fn, "overrides": {"filename": "../custom"}})["filename"],
            "custom.csv",
        )
        self.assertEqual(
            self.ok(MIRA, "run_report", {"report_id": r_with_fn, "overrides": {"filename": None}})["filename"],
            "Fallback_Name.csv",
        )
        self.assertEqual(
            self.ok(MIRA, "run_report", {"report_id": r_with_fn, "overrides": {"filename": ""}})["filename"],
            "report.csv",
        )
