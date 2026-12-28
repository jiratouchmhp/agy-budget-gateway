import unittest

from publisher import Outbox, Row, Summary, publish_pending
from relaykit import RelayClient


class PublishTests(unittest.TestCase):
    def test_sends_one_message(self):
        sent = []

        def transport(topic, messages):
            sent.extend((topic, m["id"], m["data"]) for m in messages)
            return [{"dedupe_id": m["id"], "status": "ok"} for m in messages]

        outbox = Outbox([Row(1, "orders", {"n": 1})])
        summary = publish_pending(outbox, RelayClient(transport), lambda seconds: None)
        self.assertEqual(summary, Summary(published=1, rejected=0, waiting=0))
        self.assertEqual(sent, [("orders", "outbox-1", b'{"n":1}')])
