import csv
import io
import unittest

from deskreport import User, export_org_summary, handle, open_database


class ExportTests(unittest.TestCase):
    def setUp(self):
        self.db = open_database()
        self.db.execute("INSERT INTO orgs VALUES (1, 'Harbor Support')")
        self.db.execute("INSERT INTO users VALUES (1, 1, 'manager', 'mira@example.com')")
        self.db.execute("INSERT INTO users VALUES (2, 1, 'agent', 'ann@example.com')")
        self.db.execute("INSERT INTO users VALUES (3, 1, 'customer', 'carl@example.com')")
        self.db.execute("INSERT INTO accounts VALUES (10, 1, 'Pine Bakery', 'DE-101')")
        self.db.execute(
            "INSERT INTO tickets VALUES "
            "(1, 1, 3, 2, 10, NULL, 'Printer on fire', 'open', 3, '2026-01-01', 0, 45, 500, 'call back')"
        )
        self.db.execute(
            "INSERT INTO tickets VALUES "
            "(2, 1, 3, 2, 10, NULL, 'Invoice question', 'closed', 1, '2026-01-02', 0, 15, 200, NULL)"
        )
        self.mira = User(1, 1, "manager")
        self.ann = User(2, 1, "agent")

    def test_preview_and_export(self):
        preview = handle(self.db, self.ann, "preview", {"filters": {"status": ["open"]}})
        self.assertEqual(preview["status"], 200)
        self.assertEqual([r["id"] for r in preview["rows"]], [1])
        self.assertEqual(preview["row_count"], 1)

        exported = handle(self.db, self.ann, "export", {"filters": {"status": ["open"]}})
        self.assertEqual(exported["status"], 200)
        self.assertEqual(exported["filename"], "report.csv")
        rows = list(csv.reader(io.StringIO(exported["csv"], newline="")))
        self.assertEqual(rows[0], ["id", "title", "status", "priority", "created_at", "requester", "account"])
        self.assertEqual(len(rows), 2)
        self.assertEqual(rows[1][1], "Printer on fire")

    def test_saved_report_round_trip(self):
        saved = handle(
            self.db,
            self.ann,
            "save_report",
            {"name": "Open Queue", "filters": {"status": ["open"]}, "columns": ["id", "title"]},
        )
        self.assertEqual(saved["status"], 200)
        listed = handle(self.db, self.ann, "list_reports", {})
        self.assertEqual(listed["status"], 200)
        self.assertEqual(len(listed["reports"]), 1)

        ran = handle(self.db, self.ann, "run_report", {"report_id": saved["report_id"]})
        self.assertEqual(ran["status"], 200)
        self.assertEqual(ran["row_count"], 1)

    def test_totals_for_manager(self):
        answer = handle(
            self.db,
            self.mira,
            "preview",
            {"totals": ["minutes", "refund_cents"]},
        )
        self.assertEqual(answer["status"], 200)
        self.assertEqual(answer["totals"], {"minutes": 60, "refund_cents": 700})

    def test_org_summary_digest(self):
        summary = export_org_summary(self.db, 1)
        self.assertEqual(summary["filename"], "org-1-summary.csv")
        self.assertEqual(summary["row_count"], 2)
        self.assertEqual(summary["totals"], {"minutes": 60, "refund_cents": 700})
