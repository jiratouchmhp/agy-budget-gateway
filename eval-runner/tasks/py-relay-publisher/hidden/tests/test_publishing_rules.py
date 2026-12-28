import hashlib
import random
import unittest

from publisher import Outbox, Row, Summary, publish_pending
from relaykit import MAX_BATCH_BYTES, Message, RelayClient, message_size


class Relay:
    """Acts like the relay. `answer(topic, message, try_number)` returns a reply or None for ok."""

    def __init__(self, answer=lambda topic, message, number: None, down=()):
        self.answer = answer
        self.down = set(down)
        self.batches = []
        self.waits = []
        self.log = []
        self.published = []
        self.tries = {}

    def __call__(self, topic, wire):
        self.batches.append((topic, [m["id"] for m in wire], wire))
        self.log.append("send")
        if len(self.batches) in self.down:
            raise ConnectionError("no route")
        replies, stopped = [], set()
        for message in wire:
            if message["key"] is not None and message["key"] in stopped:
                replies.append({"dedupe_id": message["id"], "status": "skipped"})
                continue
            number = self.tries[message["id"]] = self.tries.get(message["id"], 0) + 1
            reply = self.answer(topic, message, number)
            if reply is None:
                if message["id"] not in self.published:
                    self.published.append(message["id"])
                replies.append({"dedupe_id": message["id"], "status": "ok"})
            else:
                stopped.add(message["key"])
                replies.append({"dedupe_id": message["id"], **reply})
        # The SDK promises no order.
        return replies[::-1]

    def sleep(self, seconds):
        self.waits.append(seconds)
        self.log.append(seconds)

    def ids(self):
        return [ids for _, ids, _ in self.batches]


def throttled(seconds):
    return {"status": "throttled", "retry_after": seconds}


REJECT = {"status": "rejected", "reason": "bad schema"}


def run(rows, relay):
    outbox = Outbox(rows)
    return outbox, publish_pending(outbox, RelayClient(relay), relay.sleep)


class MessageTests(unittest.TestCase):
    def test_sdk_and_outbox_are_unchanged(self):
        digest = hashlib.sha256()
        for name in ("relaykit/__init__.py", "relaykit/client.py", "relaykit/errors.py", "relaykit/models.py", "publisher/outbox.py"):
            with open(name, "rb") as file:
                digest.update(file.read())
        self.assertEqual(digest.hexdigest(), "9a6a333dd73cd74011b0be660185ab5873c89e777a7b6c30b3054bd6bb16d3dd")

    def test_payload_and_attributes(self):
        relay = Relay()
        run([Row(7, "t", {"b": [1, 2], "a": "Zürich"}, "k", {"retry": 3, "ok": True, "who": "ann"})], relay)
        message = relay.batches[0][2][0]
        self.assertEqual(message["data"], '{"a":"Zürich","b":[1,2]}'.encode("utf-8"))
        self.assertEqual(message["attributes"], {"retry": "3", "ok": "True", "who": "ann"})
        self.assertEqual((message["id"], message["key"]), ("outbox-7", "k"))

    def test_nothing_to_send(self):
        relay = Relay()
        _, summary = run([], relay)
        self.assertEqual((summary, relay.batches), (Summary(0, 0, 0), []))


class BatchTests(unittest.TestCase):
    def test_batches_are_filled_and_have_one_topic(self):
        rows = [Row(i, "a" if i % 2 else "b", {"n": i}) for i in range(1, 25)]
        relay = Relay()
        _, summary = run(rows, relay)
        self.assertEqual(summary, Summary(24, 0, 0))
        self.assertEqual(sorted((topic, len(ids)) for topic, ids, _ in relay.batches), [("a", 2), ("a", 10), ("b", 2), ("b", 10)])

    def test_byte_limit_counts_everything_the_sdk_counts(self):
        def size(row_id, text):
            payload = ('{"t":"%s"}' % text).encode("utf-8")
            return message_size(Message(f"outbox-{row_id}", payload, "key", {"h": "é"}))

        fill = "é" * ((MAX_BATCH_BYTES // 2 - size(1, "")) // 2)
        self.assertEqual(size(1, fill) * 2, MAX_BATCH_BYTES)
        relay = Relay()
        run([Row(i, "t", {"t": fill}, "key", {"h": "é"}) for i in (1, 2, 3)], relay)
        self.assertEqual(relay.ids(), [["outbox-1", "outbox-2"], ["outbox-3"]])

    def test_too_large_row_is_rejected_and_does_not_block(self):
        relay = Relay()
        outbox, summary = run([Row(1, "t", {"t": "x" * MAX_BATCH_BYTES}, "k"), Row(2, "t", {}, "k")], relay)
        self.assertEqual(summary, Summary(1, 1, 0))
        self.assertEqual((outbox.get(1).state, outbox.get(1).reason), ("rejected", "too large"))
        self.assertEqual(relay.ids(), [["outbox-2"]])


class ResultTests(unittest.TestCase):
    def test_rejected_row_lets_later_rows_through(self):
        relay = Relay(lambda t, m, n: REJECT if m["id"] == "outbox-1" else None)
        outbox, summary = run([Row(1, "t", {}, "k"), Row(2, "t", {}, "k"), Row(3, "t", {}, "k")], relay)
        self.assertEqual(summary, Summary(2, 1, 0))
        self.assertEqual(outbox.get(1).reason, "bad schema")
        self.assertEqual(relay.published, ["outbox-2", "outbox-3"])
        self.assertEqual(relay.waits, [])

    def test_waits_for_the_longest_time_asked_for(self):
        times = {"outbox-1": 2.5, "outbox-2": 7.0, "outbox-3": 1.0}
        relay = Relay(lambda t, m, n: throttled(times[m["id"]]) if n == 1 and m["id"] in times else None)
        _, summary = run([Row(i, "t", {}) for i in range(1, 5)], relay)
        self.assertEqual(summary, Summary(4, 0, 0))
        self.assertEqual(relay.log, ["send", 7.0, "send"])

    def test_gives_up_after_five_tries_without_a_last_wait(self):
        relay = Relay(lambda t, m, n: throttled(1.0) if m["id"] == "outbox-1" else None)
        rows = [Row(1, "t", {}, "k"), Row(2, "t", {}, "k"), Row(3, "t", {}, "other"), Row(4, "u", {}, "k")]
        outbox, summary = run(rows, relay)
        self.assertEqual(summary, Summary(2, 0, 2))
        self.assertEqual(relay.tries["outbox-1"], 5)
        self.assertEqual([outbox.get(i).state for i in (1, 2, 3, 4)], ["waiting", "waiting", "published", "published"])
        self.assertEqual(relay.waits, [1.0] * 4)

    def test_skipped_rows_do_not_use_up_tries(self):
        def answer(topic, message, number):
            return throttled(0.5) if number < 5 else None

        relay = Relay(answer)
        _, summary = run([Row(i, "t", {}, "k") for i in (1, 2, 3)], relay)
        self.assertEqual(summary, Summary(3, 0, 0))
        self.assertEqual(relay.published, ["outbox-1", "outbox-2", "outbox-3"])

    def test_unavailable_relay_is_tried_again_with_the_same_ids(self):
        relay = Relay(down={1, 2})
        _, summary = run([Row(1, "t", {}, "k"), Row(2, "t", {}, "k")], relay)
        self.assertEqual(summary, Summary(2, 0, 0))
        self.assertEqual(relay.ids(), [["outbox-1", "outbox-2"]] * 3)
        self.assertEqual(relay.log, ["send", 1, "send", 1, "send"])

    def test_unavailable_relay_counts_as_a_try_for_the_whole_batch(self):
        relay = Relay(down=set(range(1, 100)))
        outbox, summary = run([Row(1, "t", {}), Row(2, "t", {}, "k")], relay)
        self.assertEqual(summary, Summary(0, 0, 2))
        self.assertEqual(len(relay.batches), 5)
        self.assertEqual(relay.waits, [1] * 4)

    def test_rows_are_marked_before_the_next_call(self):
        rows = [Row(i, "t", {}, "k") for i in range(1, 13)]
        outbox = Outbox(rows)
        seen = []

        def answer(topic, message, number):
            if message["id"] == "outbox-11":
                seen.append(len(outbox.pending()))
                raise RuntimeError("stopped")
            return None

        relay = Relay(answer)
        with self.assertRaises(RuntimeError):
            publish_pending(outbox, RelayClient(relay), relay.sleep)
        self.assertEqual(seen, [2])

    def test_order_holds_under_random_trouble(self):
        for seed in range(150):
            rng = random.Random(seed)
            rows = [
                Row(i, rng.choice("tu"), {"x": "y" * rng.choice([1, 200, 700])}, rng.choice(["a", "b", None]))
                for i in range(1, 31)
            ]

            def answer(topic, message, number):
                roll = rng.random()
                return throttled(rng.random()) if roll < 0.35 else REJECT if roll < 0.4 else None

            relay = Relay(answer, down=rng.sample(range(1, 20), 3))
            outbox, summary = run(rows, relay)
            states = {row.id: outbox.get(row.id).state for row in rows}
            self.assertEqual(summary.published, len(relay.published))
            self.assertEqual(summary.waiting, list(states.values()).count("waiting"))
            self.assertLessEqual(max(relay.tries.values()), 5)
            position = {int(name.split("-")[1]): i for i, name in enumerate(relay.published)}
            for topic in "tu":
                for key in "ab":
                    group = [row.id for row in rows if (row.topic, row.ordering_key) == (topic, key)]
                    places = [position[i] for i in group if i in position]
                    self.assertEqual(places, sorted(places), f"seed {seed}")
                    first_waiting = next((n for n, i in enumerate(group) if states[i] == "waiting"), len(group))
                    self.assertTrue(all(states[i] == "waiting" for i in group[first_waiting:]), f"seed {seed}")
