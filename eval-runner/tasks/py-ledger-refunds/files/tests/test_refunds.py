import unittest

from ledgerkit import LedgerClient, TransportReply
from refunds import BOOKED, RefundRequest, RefundStore, Summary, book_refunds


class RefundTests(unittest.TestCase):
    def test_empty_store(self):
        calls = []

        def transport(path, body):
            calls.append((path, body))
            return TransportReply(500)

        store = RefundStore()
        summary = book_refunds(store, LedgerClient(transport, api_key="k"), lambda seconds: None)
        self.assertEqual(summary, Summary(booked=0, rejected=0, pending=0))
        self.assertEqual(calls, [])

    def test_books_one_refund(self):
        sent = []

        def transport(path, body):
            if path == "/sessions/open":
                return TransportReply(200, {"session": "s1"})
            if path == "/sessions/close":
                return TransportReply(204)
            if path == "/refunds":
                return TransportReply(200, {"items": [], "next_page_token": None})
            if path == "/refunds/batch":
                sent.extend(body["items"])
                return TransportReply(
                    200,
                    {
                        "results": [
                            {
                                "idempotency_key": item["idempotency_key"],
                                "status": "booked",
                                "ledger_id": "lg-1",
                            }
                            for item in body["items"]
                        ]
                    },
                )
            return TransportReply(404)

        store = RefundStore([RefundRequest("rf-1", "ch-1", "EUR", "12.50", "major", "damaged")])
        summary = book_refunds(store, LedgerClient(transport, api_key="k"), lambda seconds: None)
        self.assertEqual(summary, Summary(booked=1, rejected=0, pending=0))
        self.assertEqual(
            sent,
            [
                {
                    "idempotency_key": "refund-rf-1",
                    "charge_id": "ch-1",
                    "currency": "EUR",
                    "amount_minor": 1250,
                    "reason": "damaged",
                }
            ],
        )
        saved = store.get("rf-1")
        self.assertEqual((saved.state, saved.ledger_id, saved.amount_minor, saved.idempotency_key), (BOOKED, "lg-1", 1250, "refund-rf-1"))
