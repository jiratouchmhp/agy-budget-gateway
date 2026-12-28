import unittest

from helpdesk import User, handle, open_database


class ApiTests(unittest.TestCase):
    def setUp(self):
        self.db = open_database()
        self.db.execute("INSERT INTO users VALUES (1, 1, 'agent', 'ann@example.com')")
        self.db.execute(
            "INSERT INTO tickets VALUES (1, 1, 1, 'Printer on fire', 'open', 3, '2026-01-01', 'call them')"
        )
        self.ann = User(1, 1, "agent")

    def test_search(self):
        answer = handle(self.db, self.ann, "search", {"text": "printer", "status": ["open"]})
        self.assertEqual(answer["status"], 200)
        self.assertEqual([t["id"] for t in answer["tickets"]], [1])

    def test_view(self):
        view = handle(self.db, self.ann, "save_view", {"name": "Fires", "filters": {"text": "fire"}})
        answer = handle(self.db, self.ann, "run_view", {"view_id": view["view_id"]})
        self.assertEqual(len(answer["tickets"]), 1)
