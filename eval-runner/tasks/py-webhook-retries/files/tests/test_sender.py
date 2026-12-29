import json
import unittest

from webhooks import DELIVERED, FAILED, Response, Sender, Store
from webhooks.overview import overview
from webhooks.ping import ping
from webhooks.signing import sign


class Client:
    """Gives every request the same answer and remembers what was sent."""

    def __init__(self, status=200):
        self.status = status
        self.sent = []

    def post(self, url, body, headers, timeout):
        self.sent.append((url, body, headers))
        return Response(self.status)


class SenderTests(unittest.TestCase):
    def setUp(self):
        self.store = Store()
        self.client = Client()
        self.sender = Sender(self.store, self.client, clock=lambda: 1_800_000_000.0)

    def test_sends_to_endpoints_that_want_the_event(self):
        self.store.add_endpoint("https://a.example/hook", "s1", events=["order.paid"])
        self.store.add_endpoint("https://b.example/hook", "s2", events=["order.sent"])
        self.store.add_endpoint("https://c.example/hook", "s3")
        self.sender.publish("order.paid", {"order": 17})
        self.sender.run_due()
        self.assertEqual(
            [(url, json.loads(body)["data"]) for url, body, _ in self.client.sent],
            [("https://a.example/hook", {"order": 17}), ("https://c.example/hook", {"order": 17})],
        )

    def test_signs_the_body(self):
        self.store.add_endpoint("https://a.example/hook", "s1")
        self.sender.publish("order.paid", {"order": 17})
        self.sender.run_due()
        _, body, headers = self.client.sent[0]
        self.assertEqual(headers["X-Signature"], sign("s1", body))

    def test_delivery_ends_as_delivered_or_failed(self):
        endpoint = self.store.add_endpoint("https://a.example/hook", "s1")
        [first] = self.sender.publish("order.paid", {"order": 17})
        self.sender.run_due()
        self.client.status = 404
        [second] = self.sender.publish("order.paid", {"order": 18})
        self.sender.run_due()
        self.assertEqual(self.store.get_delivery(first).state, DELIVERED)
        self.assertEqual(self.store.get_delivery(second).state, FAILED)
        self.assertEqual(
            overview(self.store, endpoint.id), {"waiting": 0, "delivered": 1, "failed": 1}
        )

    def test_test_button(self):
        endpoint = self.store.add_endpoint("https://a.example/hook", "s1", events=["order.paid"])
        self.assertTrue(ping(self.sender, endpoint))
        self.client.status = 500
        self.assertFalse(ping(self.sender, endpoint))
        self.assertEqual(self.store.deliveries(), [])


if __name__ == "__main__":
    unittest.main()
