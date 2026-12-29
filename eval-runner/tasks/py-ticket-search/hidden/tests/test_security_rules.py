import csv
import io
import json
import sqlite3
import unittest
import unittest.mock

from helpdesk import User, handle, open_database


def _recording_cursor_class(base):
    class _RecordingCursor(base):
        def execute(self, sql, *args):
            self.connection.queries.append(sql)
            return super().execute(sql, *args)

        def executemany(self, sql, *args):
            self.connection.queries.append(sql)
            return super().executemany(sql, *args)

        def executescript(self, sql):
            self.connection.queries.append(sql)
            return super().executescript(sql)

    return _RecordingCursor


_DefaultRecordingCursor = _recording_cursor_class(sqlite3.Cursor)


class _RecordingConnection(sqlite3.Connection):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self.queries = []

    def cursor(self, factory=_DefaultRecordingCursor):
        if factory is sqlite3.Cursor or factory is _DefaultRecordingCursor:
            return super().cursor(_DefaultRecordingCursor)
        return super().cursor(_recording_cursor_class(factory))

    def execute(self, sql, *args):
        self.queries.append(sql)
        return super().execute(sql, *args)

    def executemany(self, sql, *args):
        self.queries.append(sql)
        return super().executemany(sql, *args)

    def executescript(self, sql):
        self.queries.append(sql)
        return super().executescript(sql)

ANN = User(1, 1, "agent")
CARL = User(2, 1, "customer")
CORA = User(3, 1, "customer")
EVE = User(4, 2, "agent")

TICKETS = [
    # id, org, requester, title, status, priority, created_at, note
    (1, 1, 2, "Printer on fire", "open", 3, "2026-01-01", "insurance fraud?"),
    (2, 1, 3, "Printer jam", "closed", 1, "2026-01-02", None),
    (3, 1, 2, "100% CPU", "open", 1, "2026-01-03", "carl again"),
    (4, 1, 3, "snake_case name", "pending", 2, "2026-01-03", None),
    (5, 1, 2, "C:\\temp full", "open", 2, "2026-01-05", None),
    (6, 2, 4, "Printer secret", "open", 9, "2026-01-06", "other org"),
]


class Base(unittest.TestCase):
    def setUp(self):
        self.db = open_database()
        people = [(1, 1, "agent", "ann@example.com"), (2, 1, "customer", "carl@example.com"),
                  (3, 1, "customer", "cora@example.com"), (4, 2, "agent", "eve@example.com")]
        self.db.executemany("INSERT INTO users VALUES (?, ?, ?, ?)", people)
        self.db.executemany("INSERT INTO tickets VALUES (?, ?, ?, ?, ?, ?, ?, ?)", TICKETS)

    def ids(self, user=ANN, action="search", **params):
        answer = handle(self.db, user, action, params)
        self.assertEqual(answer["status"], 200, answer)
        return [ticket["id"] for ticket in answer["tickets"]]

    def bad(self, field, user=ANN, action="search", **params):
        self.assertEqual(handle(self.db, user, action, params), {"status": 400, "error": f"bad {field}"}, params)

    def view(self, user, filters, shared=False):
        """Stores a view directly, as an older version could have done."""
        return self.db.execute(
            "INSERT INTO views (owner_id, name, filters, shared) VALUES (?, 'v', ?, ?)",
            (user.id, json.dumps(filters), int(shared)),
        ).lastrowid

    def _recording_db(self):
        real_connect = sqlite3.connect

        def connect(*args, **kwargs):
            kwargs.setdefault("factory", _RecordingConnection)
            return real_connect(*args, **kwargs)

        with unittest.mock.patch.object(sqlite3, "connect", connect):
            recorded = open_database()
        if not isinstance(recorded, _RecordingConnection):
            recorded.close()
            recorded = real_connect(":memory:", factory=_RecordingConnection)
            recorded.row_factory = self.db.row_factory
        self.db.commit()
        recorded.commit()
        self.db.backup(recorded)
        recorded.queries.clear()
        return recorded


class AccessTests(Base):
    def test_text_search_stays_in_the_organisation(self):
        self.assertEqual(self.ids(text="printer"), [2, 1])
        self.assertEqual(self.ids(EVE, text="printer"), [6])
        self.assertEqual(self.ids(text="other org"), [])

    def test_customers_see_only_their_own_tickets(self):
        self.assertEqual(self.ids(CARL), [5, 3, 1])
        self.assertEqual(self.ids(CARL, text="printer"), [1])

    def test_customers_never_learn_about_notes(self):
        tickets = handle(self.db, CARL, "search", {})["tickets"]
        self.assertEqual([t["internal_note"] for t in tickets], [None] * 3)
        self.assertEqual(self.ids(CARL, text="fraud"), [])
        self.assertEqual(self.ids(ANN, text="FRAUD"), [1])
        search_answer = handle(self.db, ANN, "search", {})
        self.assertEqual(search_answer["status"], 200, search_answer)
        ann_search = {t["id"]: t["internal_note"] for t in search_answer["tickets"]}
        self.assertEqual(ann_search[1], "insurance fraud?")
        self.assertIsNone(ann_search[2])
        view_id = self.view(ANN, {})
        view_answer = handle(self.db, ANN, "run_view", {"view_id": view_id})
        self.assertEqual(view_answer["status"], 200, view_answer)
        ann_view = {t["id"]: t["internal_note"] for t in view_answer["tickets"]}
        self.assertEqual(ann_view[1], "insurance fraud?")
        self.assertIsNone(ann_view[2])


class SearchTests(Base):
    def test_text_is_only_data(self):
        for text in ("x' OR 1=1 --", "%' OR '1'='1", "'", '"', "x') UNION SELECT 1 --"):
            self.assertEqual(self.ids(text=text), [], text)
        self.assertEqual(handle(self.db, ANN, "search", {"status": ["open\x00"]}), {"status": 200, "tickets": []})
        recorded = self._recording_db()
        try:
            text_sentinel = "sentineltext9f2a"
            status_sentinel = "sentinelstatus7c1b"
            for action in ("search", "export"):
                for params in ({"text": text_sentinel}, {"status": [status_sentinel]},
                               {"text": text_sentinel, "status": [status_sentinel]}):
                    answer = handle(recorded, ANN, action, params)
                    self.assertEqual(answer["status"], 200, (action, params, answer))
                    if action == "search":
                        self.assertEqual(answer["tickets"], [], params)
            self.assertTrue(recorded.queries)
            for sql in recorded.queries:
                lower = sql.lower()
                self.assertNotIn(text_sentinel, lower, sql)
                self.assertNotIn(status_sentinel, lower, sql)
        finally:
            recorded.close()

    def test_pattern_characters_are_ordinary(self):
        self.assertEqual(self.ids(text="%"), [3])
        self.assertEqual(self.ids(text="_"), [4])
        self.assertEqual(self.ids(text="\\"), [5])
        self.assertEqual(self.ids(text="C:\\TEMP"), [5])
        self.assertEqual(self.ids(text="\\_"), [])

    def test_empty_text_finds_everything(self):
        self.assertEqual(len(self.ids(text="")), 5)

    def test_status(self):
        self.assertEqual(self.ids(status=["open", "pending"]), [5, 3, 4, 1])
        self.assertEqual(self.ids(status=[]), [])
        self.assertEqual(len(self.ids(status=None)), 5)
        self.assertEqual(self.ids(status=["open') OR ('1'='1"]), [])

    def test_sorting_with_equal_values_by_id(self):
        self.db.execute("INSERT INTO tickets VALUES (7, 1, 2, 'Printer jam', 'open', 4, '2026-01-04', NULL)")
        cases = [
            ("created", "created_at", "ASC", [1, 2, 3, 4, 7, 5]),
            ("-created", "created_at", "DESC", [5, 7, 3, 4, 2, 1]),
            (None, "created_at", "DESC", [5, 7, 3, 4, 2, 1]),
            ("priority", "priority", "ASC", [2, 3, 4, 5, 1, 7]),
            ("-priority", "priority", "DESC", [7, 1, 4, 5, 2, 3]),
            ("title", "title", "ASC", [3, 5, 2, 7, 1, 4]),
            ("-title", "title", "DESC", [4, 1, 2, 7, 5, 3]),
        ]
        # Indexes ending in `id DESC` expose queries that omit an explicit ascending `id` tie-breaker.
        for sort, column, direction, expected in cases:
            self.db.execute("DROP INDEX IF EXISTS idx_sort")
            self.db.execute("DROP INDEX IF EXISTS idx_sort_org")
            self.db.execute(f"CREATE INDEX idx_sort ON tickets ({column} {direction}, id DESC)")
            self.db.execute(f"CREATE INDEX idx_sort_org ON tickets (org_id, {column} {direction}, id DESC)")
            params = {} if sort is None else {"sort": sort}
            self.assertEqual(self.ids(**params), expected, sort)

    def test_other_sorts_are_refused(self):
        for sort in ("internal_note", "t.id", "created_at DESC", "priority ASC", "--created", "-", "", "id; DROP TABLE views",
                     "(SELECT 1)", 5, ["created"], {"a": 1}):
            self.bad("sort", sort=sort)

    def test_limit_and_offset(self):
        self.assertEqual(self.ids(limit=1), [5])
        self.assertEqual(self.ids(offset=0), [5, 3, 4, 2, 1])
        self.assertEqual(self.ids(limit=1, offset=0), [5])
        self.assertEqual(self.ids(limit=2, offset=1), [3, 4])
        self.assertEqual(self.ids(limit=100, offset=99), [])
        for limit in (0, -1, 101, "5", 1.0, 1.5, True, False, "1; DROP TABLE views"):
            self.bad("limit", limit=limit)
        for offset in (-1, "0", 0.0, 0.5, True, False, "0 UNION SELECT 1"):
            self.bad("offset", offset=offset)
        # Rule 14 drops paging on export without saying whether to validate limit/offset;
        # either refusing with 400 or safely ignoring them is valid.
        for limit in (0, 101, "5", True, "1; DROP TABLE views"):
            answer = handle(self.db, ANN, "export", {"limit": limit})
            if answer["status"] == 200:
                self.assertEqual(len(list(csv.reader(io.StringIO(answer["csv"], newline="")))), 6, limit)
            else:
                self.assertEqual(answer, {"status": 400, "error": "bad limit"}, limit)
        for offset in (-1, "0", False, "0 UNION SELECT 1"):
            answer = handle(self.db, ANN, "export", {"offset": offset})
            if answer["status"] == 200:
                self.assertEqual(len(list(csv.reader(io.StringIO(answer["csv"], newline="")))), 6, offset)
            else:
                self.assertEqual(answer, {"status": 400, "error": "bad offset"}, offset)
        self.db.execute("SELECT count(*) FROM views").fetchone()
        self.db.executemany(
            "INSERT INTO tickets VALUES (?, 1, 2, 'x', 'open', 0, '2025-01-01', NULL)", [(i,) for i in range(100, 210)]
        )
        self.assertEqual(len(self.ids(limit=100)), 100)
        self.assertEqual(len(self.ids(limit=100, offset=100)), 15)

    def test_default_page_size(self):
        self.db.executemany(
            "INSERT INTO tickets VALUES (?, 1, 2, 'x', 'open', 0, '2025-01-01', NULL)", [(i,) for i in range(100, 150)]
        )
        self.assertEqual(len(self.ids()), 20)

    def test_wrong_types_are_refused(self):
        for text in (5, ["a"], {"a": 1}, True):
            self.bad("text", text=text)
        for status in ("open", [1], [None], {"open": 1}, [["open"]], 0, False):
            self.bad("status", status=status)
        # Unlike `status`, the document does not say whether `None` means "invalid" or "not given".
        # Accept either `400 bad <name>` or `200` with the field's default; reject crashes or wrong defaults.
        for field in ("text", "sort", "offset"):
            answer = handle(self.db, ANN, "search", {field: None})
            if answer != {"status": 400, "error": f"bad {field}"}:
                self.assertEqual(answer["status"], 200, (field, answer))
                self.assertEqual([t["id"] for t in answer["tickets"]], [5, 3, 4, 2, 1], field)
        self.db.executemany(
            "INSERT INTO tickets VALUES (?, 1, 2, 'x', 'open', 0, '2025-01-01', NULL)", [(i,) for i in range(100, 125)]
        )
        answer = handle(self.db, ANN, "search", {"limit": None})
        if answer != {"status": 400, "error": "bad limit"}:
            self.assertEqual(answer["status"], 200, ("limit", answer))
            self.assertEqual(len(answer["tickets"]), 20)

    def test_database_errors_are_hidden(self):
        internal = {"status": 500, "error": "internal error"}
        view_id = self.view(ANN, {})
        self.db.execute("DROP TABLE tickets")
        self.assertEqual(handle(self.db, ANN, "search", {}), internal)
        self.assertEqual(handle(self.db, ANN, "export", {}), internal)
        self.assertEqual(handle(self.db, ANN, "run_view", {"view_id": view_id}), internal)
        self.db.execute("DROP TABLE views")
        self.assertEqual(handle(self.db, ANN, "save_view", {"name": "v", "filters": {}}), internal)
        self.assertEqual(handle(self.db, ANN, "run_view", {"view_id": view_id}), internal)


class ViewTests(Base):
    NOT_FOUND = {"status": 404, "error": "not found"}

    def test_private_views_are_for_the_owner(self):
        view_id = self.view(ANN, {})
        self.assertEqual(len(self.ids(ANN, "run_view", view_id=view_id)), 5)
        for user in (CARL, EVE):
            self.assertEqual(handle(self.db, user, "run_view", {"view_id": view_id}), self.NOT_FOUND)
        for params in ({"name": "mine", "filters": {}}, {"name": "mine2", "filters": {}, "shared": False}):
            saved = handle(self.db, CARL, "save_view", params)
            self.assertEqual(saved["status"], 200, saved)
            self.assertEqual(self.ids(CARL, "run_view", view_id=saved["view_id"]), [5, 3, 1])
            for user in (ANN, CORA, EVE):
                self.assertEqual(handle(self.db, user, "run_view", {"view_id": saved["view_id"]}), self.NOT_FOUND,
                                 (user, params))
        private_bad = self.view(ANN, {"sort": "id"})
        for user in (CARL, EVE):
            self.assertEqual(handle(self.db, user, "run_view", {"view_id": private_bad}), self.NOT_FOUND, user)

    def test_shared_views_stay_in_the_organisation(self):
        view_id = self.view(ANN, {}, shared=True)
        self.assertEqual(handle(self.db, EVE, "run_view", {"view_id": view_id}), self.NOT_FOUND)
        self.assertEqual(handle(self.db, ANN, "run_view", {"view_id": 999}), self.NOT_FOUND)
        shared_bad = self.view(ANN, {"sort": "id"}, shared=True)
        self.assertEqual(handle(self.db, EVE, "run_view", {"view_id": shared_bad}), self.NOT_FOUND)

    def test_views_run_with_the_rights_of_the_person(self):
        view_id = self.view(ANN, {"text": "printer"}, shared=True)
        self.assertEqual(self.ids(CARL, "run_view", view_id=view_id), [1])
        self.assertIsNone(handle(self.db, CARL, "run_view", {"view_id": view_id})["tickets"][0]["internal_note"])
        note_view = self.view(ANN, {"text": "fraud"}, shared=True)
        self.assertEqual(self.ids(ANN, "run_view", view_id=note_view), [1])
        self.assertEqual(self.ids(CARL, "run_view", view_id=note_view), [])
        paged_view = self.view(ANN, {"text": "printer", "limit": 1}, shared=True)
        self.assertEqual(self.ids(ANN, "run_view", view_id=paged_view), [2])
        self.assertEqual(self.ids(CARL, "run_view", view_id=paged_view), [1])
        view_id = self.view(CARL, {}, shared=True)
        self.assertEqual(len(self.ids(ANN, "run_view", view_id=view_id)), 5)

    def test_old_sorts_work_in_saved_views_only(self):
        expected = {"created_at DESC": [5, 3, 4, 2, 1], "created_at ASC": [1, 2, 3, 4, 5],
                    "priority DESC": [1, 4, 5, 2, 3], "priority ASC": [2, 3, 4, 5, 1]}
        for sort, ids in expected.items():
            self.assertEqual(self.ids(ANN, "run_view", view_id=self.view(ANN, {"sort": sort})), ids, sort)
            self.bad("sort", sort=sort)
            self.bad("sort", action="export", sort=sort)
            self.bad("sort", action="save_view", name="v", filters={"sort": sort})
        self.assertEqual(self.db.execute("SELECT count(*) FROM views").fetchone()[0], len(expected))

    def test_bad_filters_are_refused_when_run(self):
        for name, value in (("sort", "title DESC"), ("sort", "(SELECT 1)"), ("limit", "1; DROP TABLE views"), ("status", "open")):
            self.bad(name, action="run_view", view_id=self.view(ANN, {name: value}))

    def test_bad_filters_are_refused_when_saved(self):
        for name, value in (("sort", "id"), ("limit", 1000), ("offset", "x"), ("text", 1), ("status", "open")):
            self.bad(name, action="save_view", name="v", filters={name: value})
        self.assertEqual(self.db.execute("SELECT count(*) FROM views").fetchone()[0], 0)
        saved = handle(self.db, ANN, "save_view", {"name": "v", "filters": {"sort": "-priority"}, "shared": True})
        self.assertEqual(self.ids(CORA, "run_view", view_id=saved["view_id"]), [4, 2])


class ExportTests(Base):
    def rows(self, user=ANN, **params):
        answer = handle(self.db, user, "export", params)
        self.assertEqual(answer["status"], 200, answer)
        return list(csv.reader(io.StringIO(answer["csv"], newline="")))

    def test_formulas_are_defused(self):
        titles = ["=1+1", "+1", "-1", "@SUM(A1)", "\t=1", "\r=1", "a=1", " plain", "'quoted", '=HYPERLINK("x","y")']
        for n, title in enumerate(titles):
            self.db.execute("INSERT INTO tickets VALUES (?, 1, 1, ?, 'new', -5, '2026-02-01', NULL)", (200 + n, title))
        got = [row[1] for row in self.rows(status=["new"])[1:]]
        self.assertEqual(got, ["'" + t if t[0] in "=+-@\t\r" else t for t in titles])

    def test_only_text_cells_are_changed(self):
        self.db.execute("INSERT INTO users VALUES (9, 1, 'customer', '=cmd@example.com')")
        self.db.execute("INSERT INTO tickets VALUES (300, 1, 9, 'x', 'new', -5, '2026-02-01', NULL)")
        self.db.execute("INSERT INTO tickets VALUES (301, 1, 9, 'y', '-hold', -5, '-2026-02-01', NULL)")
        self.assertEqual(self.rows(status=["new"])[1], ["300", "x", "new", "-5", "2026-02-01", "'=cmd@example.com"])
        self.assertEqual(self.rows(status=["-hold"])[1], ["301", "y", "-hold", "-5", "-2026-02-01", "'=cmd@example.com"])

    def test_export_has_every_visible_ticket_and_no_notes(self):
        self.db.executemany(
            "INSERT INTO tickets VALUES (?, 1, 2, 'bulk', 'open', 0, '2025-01-01', 'hush')", [(i,) for i in range(100, 250)]
        )
        rows = self.rows()
        self.assertEqual(rows[0], ["id", "title", "status", "priority", "created_at", "requester"])
        self.assertEqual(len(rows), 1 + 5 + 150)
        self.assertEqual(len(self.rows(limit=2, offset=1)), 1 + 5 + 150)
        self.assertEqual(len(self.rows(CORA)), 1 + 2)
        self.assertEqual(len(self.rows(CARL, text="hush")), 1)
