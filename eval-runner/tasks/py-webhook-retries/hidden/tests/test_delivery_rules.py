import hashlib
import hmac
import json
import os
import threading
import time
import unittest
from dataclasses import dataclass, replace
from email.utils import formatdate
from typing import Dict

from webhooks import DELIVERED, FAILED, WAITING, NetworkError, Response, Sender, Settings, Store, admin
from webhooks.overview import overview
from webhooks.ping import ping

START = 1_800_000_000.0

# Limits that no test reaches by accident. Each test sets the ones it is about.
SETTINGS = Settings(
    first_wait=10,
    max_wait=10,
    max_retry_after=100_000,
    pause_after=1_000,
    first_pause=1_000,
    max_pause=100_000,
    max_attempts=1_000,
    max_age=1_000_000,
)


class Endless(BaseException):
    """A run did not come to an end."""


class Stopped(BaseException):
    """The process was stopped."""


class Clock:
    def __init__(self):
        self.now = START
        self.reads = 0

    def __call__(self):
        self.reads += 1
        if self.reads > 100_000:
            raise Endless
        return self.now


@dataclass
class Call:
    url: str
    body: bytes
    headers: Dict[str, str]
    at: float

    @property
    def number(self):
        return json.loads(self.body)["data"].get("number")


class Client:
    """Plays the servers of the customers.

    `answers[name]` is what https://name.example answers, one after the other: a status, a status with
    headers, or an exception. The last one is repeated. Without an entry the answer is 200.
    """

    def __init__(self, clock):
        self.clock = clock
        self.calls = []
        self.answers = {}
        self.seconds = 0
        # What happens while the next requests are open.
        self.meanwhile = []

    def post(self, url, body, headers, timeout=None):
        lower = {name.lower(): value for name, value in headers.items()}
        self.calls.append(Call(url, body, lower, self.clock.now))
        if len(self.calls) > 1_000:
            raise Endless
        if self.meanwhile:
            self.meanwhile.pop(0)()
        self.clock.now += self.seconds
        answers = self.answers.get(url.split("//")[1].split(".")[0], [200])
        answer = answers.pop(0) if len(answers) > 1 else answers[0]
        if isinstance(answer, BaseException):
            raise answer
        return Response(*answer) if isinstance(answer, tuple) else Response(answer)


class Base(unittest.TestCase):
    def setUp(self):
        self.clock = Clock()
        self.client = Client(self.clock)
        self.rows = {}
        self.settings = SETTINGS
        self.restart()

    def use(self, **settings):
        self.settings = replace(SETTINGS, **settings)
        self.restart()

    def restart(self):
        """A new process that opens the same table."""
        self.store = Store(self.rows)
        self.sender = Sender(self.store, self.client, self.clock, self.settings)

    def web_app(self):
        """The web app has its own store on the same table."""
        return Store(self.rows)

    def endpoint(self, name):
        """An endpoint that wants only the event with its own name. Returns its ID."""
        return self.web_app().add_endpoint(f"https://{name}.example/hook", f"key-{name}", [name]).id

    def publish(self, name, number):
        [delivery_id] = self.sender.publish(name, {"number": number})
        return delivery_id

    def states(self, *delivery_ids):
        return [self.web_app().get_delivery(delivery_id).state for delivery_id in delivery_ids]

    def run_at(self, seconds):
        """Runs that long after START. Returns the numbers of the events that were sent."""
        self.clock.now = START + seconds
        before = len(self.client.calls)
        self.sender.run_due()
        return [call.number for call in self.client.calls[before:]]

    def check(self, timeline):
        for seconds, numbers in timeline.items():
            self.assertEqual(self.run_at(seconds), numbers, f"sent after {seconds} seconds")


class StateTests(Base):
    def test_delivery_stays_waiting_while_request_is_open(self):
        endpoint = self.endpoint("a")
        first, second = self.publish("a", 1), self.publish("a", 2)
        self.client.answers["a"] = [500, 200, 404]
        seen = []

        def inspect():
            seen.append((self.states(first, second), overview(self.web_app(), endpoint)))

        self.client.meanwhile = [inspect, inspect, inspect]
        self.check({0: [1], 10: [1, 2]})
        self.assertEqual(
            seen,
            [
                ([WAITING, WAITING], {WAITING: 2, DELIVERED: 0, FAILED: 0}),
                ([WAITING, WAITING], {WAITING: 2, DELIVERED: 0, FAILED: 0}),
                ([DELIVERED, WAITING], {WAITING: 1, DELIVERED: 1, FAILED: 0}),
            ],
        )
        self.assertEqual(self.states(first, second), [DELIVERED, FAILED])
        self.assertEqual(overview(self.web_app(), endpoint), {WAITING: 0, DELIVERED: 1, FAILED: 1})


class OrderTests(Base):
    def test_long_queue_keeps_the_published_order(self):
        self.endpoint("a")
        self.endpoint("b")
        for number in range(1, 13):
            self.publish("a", number)
        self.publish("b", 99)
        self.client.answers["a"] = [500, 200]
        self.assertCountEqual(self.run_at(0), [1, 99])
        self.assertEqual(self.run_at(10), list(range(1, 13)))

    def overlapping_runs(self, answers):
        """The timer starts a second run while the first request of the first one is open.

        The endpoint without the open request gives these answers.
        """
        for name, numbers in (("a", (1, 2)), ("b", (3, 4))):
            self.endpoint(name)
            for number in numbers:
                self.publish(name, number)
        second = {}

        def timer():
            before = len(self.client.calls)
            self.client.answers["b" if self.client.calls[0].number == 1 else "a"] = answers
            thread = threading.Thread(target=self.sender.run_due, daemon=True)
            thread.start()
            thread.join(4)
            second["ended"] = not thread.is_alive()
            second["sent"] = [call.number for call in self.client.calls[before:]]

        self.client.meanwhile = [timer]
        self.sender.run_due()
        return second

    def test_second_run_does_the_other_endpoint(self):
        second = self.overlapping_runs([200])
        others = [3, 4] if self.client.calls[0].number == 1 else [1, 2]
        self.assertEqual(second, {"ended": True, "sent": others})

    def test_overlapping_runs_send_nothing_twice(self):
        self.overlapping_runs([500, 200])
        sent = [call.number for call in self.client.calls]
        # The other endpoint has to wait after its first answer.
        self.assertCountEqual(sent, [1, 2, 3] if sent[0] == 1 else [1, 3, 4])

    def test_run_checks_clock_and_table_before_every_request(self):
        self.endpoint("a")
        self.endpoint("b")
        disabled = self.endpoint("c")
        self.publish("b", 2)
        self.client.answers["b"] = [500, 200]
        # Delivery 2 waits until 10 seconds after START.
        self.check({0: [2]})
        self.clock.now = START + 1
        self.publish("a", 1)
        # While delivery 1 is open for 20 seconds, delivery 2 becomes due and goes out in the same run.
        self.client.seconds = 20
        self.assertEqual(self.run_at(1), [1, 2])

        self.client.seconds = 0
        first, second = self.publish("c", 3), self.publish("c", 4)
        self.client.meanwhile = [lambda: admin.set_enabled(self.web_app(), disabled, False)]
        self.assertEqual(self.run_at(50), [3])
        self.assertEqual(self.states(first, second), [DELIVERED, WAITING])


class AnswerTests(Base):
    def test_only_some_answers_are_tried_again(self):
        cases = [
            (200, DELIVERED),
            (204, DELIVERED),
            (400, FAILED),
            (404, FAILED),
            (410, FAILED),
            (422, FAILED),
            (302, WAITING),
            (408, WAITING),
            (429, WAITING),
            (500, WAITING),
            (503, WAITING),
            (NetworkError("no route"), WAITING),
        ]
        deliveries = []
        for number, (answer, _) in enumerate(cases):
            self.endpoint(f"e{number}")
            self.client.answers[f"e{number}"] = [answer, 200]
            deliveries.append(self.publish(f"e{number}", number))
        self.assertCountEqual(self.run_at(0), range(len(cases)))
        self.assertEqual(self.states(*deliveries), [state for _, state in cases])
        again = [number for number, (_, state) in enumerate(cases) if state == WAITING]
        self.assertCountEqual(self.run_at(10), again)

    def test_unexpected_error_goes_up_and_the_next_run_sends_again(self):
        self.use(max_attempts=2)
        self.endpoint("a")
        delivery = self.publish("a", 1)
        self.client.answers["a"] = [ValueError("bad header"), 500, 200]
        with self.assertRaises(ValueError):
            self.sender.run_due()
        self.assertEqual(self.states(delivery), [WAITING])
        self.check({1: [1]})
        self.assertEqual(self.states(delivery), [WAITING])
        self.check({11: [1]})
        self.assertEqual(self.states(delivery), [DELIVERED])


class WaitTests(Base):
    def set_time_zone(self, name):
        if name is None:
            os.environ.pop("TZ", None)
        else:
            os.environ["TZ"] = name
        time.tzset()

    def test_waits_double_up_to_a_limit_until_we_give_up(self):
        self.use(first_wait=10, max_wait=35, max_attempts=5)
        self.endpoint("a")
        first, second = self.publish("a", 1), self.publish("a", 2)
        self.client.answers["a"] = [500, 500, 500, 500, 500, 200]
        self.check({0: [1], 9: [], 10: [1], 29: [], 30: [1], 64: [], 65: [1], 99: []})
        self.assertEqual(self.states(first, second), [WAITING, WAITING])
        self.check({100: [1, 2]})
        self.assertEqual(self.states(first, second), [FAILED, DELIVERED])

    def test_waiting_starts_when_the_answer_arrives(self):
        self.use(first_wait=10, max_wait=10, pause_after=3, first_pause=200)
        self.endpoint("a")
        self.publish("a", 1)
        self.client.seconds = 30
        self.client.answers["a"] = [
            NetworkError("nothing for 30 seconds"),
            500,
            500,
            (429, {"Retry-After": "120"}),
            200,
        ]
        # NetworkError finishes at 30 -> 40; 500 finishes at 70 -> 80;
        # third failure finishes at 110 -> pause 200 -> 310;
        # 429 finishes at 340 (no pause) -> Retry-After 120 -> 460.
        self.check({0: [1], 39: [], 40: [1], 79: [], 80: [1], 309: [], 310: [1], 459: [], 460: [1]})

    def test_retry_after_in_seconds_or_as_a_date(self):
        # The date is in GMT, wherever the server stands.
        self.addCleanup(self.set_time_zone, os.environ.get("TZ"))
        self.set_time_zone("EST5")
        self.use(max_retry_after=1_000)
        self.endpoint("a")
        self.publish("a", 1)
        self.publish("a", 2)
        self.client.answers["a"] = [
            (503, {"Retry-After": "120"}),
            (429, {"retry-after": formatdate(START + 500, usegmt=True)}),
            (503, {"RETRY-AFTER": "3"}),
            (503, {"Retry-After": "86400"}),
            (503, {"Retry-After": formatdate(START + 86_400, usegmt=True)}),
            (503, {"Retry-After": "soon"}),
            (200, {"Retry-After": "5000"}),
            200,
        ]
        self.check({0: [1], 119: [], 120: [1], 499: [], 500: [1]})
        # 3 seconds are shorter than the waiting time.
        self.check({509: [], 510: [1]})
        # A day is longer than we want to wait, as seconds or as a date.
        self.check({1_509: [], 1_510: [1], 2_509: [], 2_510: [1]})
        # Nobody knows when "soon" is, and Retry-After on a 2xx answer is ignored.
        self.check({2_519: [], 2_520: [1, 2]})

    def test_retry_after_holds_for_the_next_delivery_too(self):
        self.use(max_attempts=1)
        self.endpoint("a")
        for number in (1, 2, 3):
            self.publish("a", number)
        self.client.answers["a"] = [(503, {"Retry-After": "120"}), (403, {"Retry-After": "50"}), 200]
        self.check({0: [1], 119: [], 120: [2], 169: [], 170: [3]})


class PauseTests(Base):
    def test_refused_deliveries_count(self):
        self.use(pause_after=3, first_pause=1_000)
        self.endpoint("a")
        for number in range(1, 6):
            self.publish("a", number)
        self.client.answers["a"] = [404]
        self.check({0: [1, 2, 3], 999: [], 1_000: [4]})

    def test_busy_answers_leave_the_count_alone(self):
        self.use(pause_after=3, first_pause=1_000)
        self.endpoint("a")
        self.publish("a", 1)
        self.client.answers["a"] = [500, 500, 429, 500, 429, 200]
        # The third failure comes after 30 seconds.
        self.check({0: [1], 10: [1], 20: [1], 30: [1], 40: [], 1_029: [], 1_030: [1], 1_040: [1]})

    def test_every_further_failure_doubles_the_pause(self):
        self.use(first_wait=1, max_wait=1, pause_after=2, first_pause=100, max_pause=300)
        self.endpoint("a")
        self.publish("a", 1)
        self.client.answers["a"] = [500, 500, 500, 500, 500, 200, 500, 500, 200]
        self.check({0: [1], 1: [1], 100: []})
        # Published during the pause.
        self.publish("a", 2)
        self.check({101: [1], 300: [], 301: [1], 600: [], 601: [1]})
        # The first delivery gets through, and the second one starts to count from 0.
        self.check({900: [], 901: [1, 2], 902: [2], 1_001: [], 1_002: [2]})

    def test_resume_starts_over_but_respects_retry_after(self):
        self.use(first_wait=50, max_wait=50, pause_after=2, first_pause=2_000)
        endpoint = self.endpoint("a")
        self.publish("a", 1)
        self.client.answers["a"] = [500, 500, 500, (503, {"Retry-After": "300"}), 200]
        self.check({0: [1], 50: [1], 60: []})
        admin.resume(self.web_app(), endpoint)
        # One failure is not enough for a pause now.
        self.check({61: [1], 110: [], 111: [1], 120: []})
        admin.resume(self.web_app(), endpoint)
        self.check({121: [], 410: [], 411: [1]})


class GiveUpTests(Base):
    def test_gives_up_at_once_when_the_pause_ends_too_late(self):
        self.use(pause_after=3, first_pause=600, max_age=1_000)
        self.endpoint("a")
        first = self.publish("a", 1)
        self.clock.now = START + 100
        self.publish("a", 2)
        self.client.answers["a"] = [500, 500, 500, 200]
        self.check({450: [1], 460: [1]})
        self.assertEqual(self.states(first), [WAITING])
        # The pause ends after 1070 seconds.
        self.check({470: [1]})
        self.assertEqual(self.states(first), [FAILED])
        self.check({1_069: [], 1_070: [2]})

        # The delivery's own wait alone pushes the next attempt past max_age (no pause, no Retry-After).
        self.endpoint("b")
        self.clock.now = START + 2_000
        b_first = self.publish("b", 3)
        self.clock.now = START + 2_500
        b_second = self.publish("b", 4)
        self.client.answers["b"] = [500, 200]
        # Next attempt of 3 would be at 3005 > 3000, so 3 fails at once and 4 goes out right away.
        self.check({2_995: [3, 4]})
        self.assertEqual(self.states(b_first, b_second), [FAILED, DELIVERED])

        # Retry-After alone pushes the next attempt past max_age (no pause).
        self.endpoint("c")
        self.clock.now = START + 4_000
        c_first = self.publish("c", 5)
        self.client.answers["c"] = [(503, {"Retry-After": "700"}), 200]
        # Retry-After ends at 5001 > 5000, so 5 fails at once.
        self.check({4_301: [5]})
        self.assertEqual(self.states(c_first), [FAILED])

    def test_delivery_whose_turn_comes_too_late_is_not_sent(self):
        self.use(max_age=1_000)
        self.endpoint("a")
        first, second = self.publish("a", 1), self.publish("a", 2)
        self.clock.now = START + 300
        third = self.publish("a", 3)
        self.client.answers["a"] = [(503, {"Retry-After": "700"}), 200]
        self.check({301: [1], 1_000: [], 1_001: [3]})
        self.assertEqual(self.states(first, second, third), [FAILED, FAILED, DELIVERED])


class RequestTests(Base):
    def test_every_attempt_has_the_same_body(self):
        self.endpoint("a")
        self.clock.now = START + 0.75
        delivery = self.publish("a", 1)
        self.client.answers["a"] = [500, 200]
        self.check({4: [1], 14: [1]})
        first, second = self.client.calls
        self.assertEqual(first.body, second.body)
        self.assertEqual(
            json.loads(first.body),
            {"id": delivery, "event": "a", "time": int(START), "data": {"number": 1}},
        )
        for call in (first, second):
            self.assertEqual(call.headers["webhook-id"], str(delivery))

    def test_every_attempt_is_signed_with_its_own_time(self):
        self.endpoint("a")
        self.publish("a", 1)
        self.publish("a", 2)
        self.client.seconds = 20.75
        self.client.answers["a"] = [200, 500, 200]
        self.check({2: [1, 2], 60: [2]})
        for call, seconds in zip(self.client.calls, (2, 22, 60)):
            start = int(START) + seconds
            signed = hmac.new(b"key-a", b"%d.%s" % (start, call.body), hashlib.sha256).hexdigest()
            self.assertEqual(call.headers["webhook-signature"], f"t={start},v1={signed}")
            old = hmac.new(b"key-a", call.body, hashlib.sha256).hexdigest()
            self.assertEqual(call.headers["x-signature"], f"sha256={old}")


class ChangeTests(Base):
    def test_new_process_goes_on_where_the_last_one_stopped(self):
        def old_row(number, state):
            return (
                '{"id": %d, "endpoint_id": 1, "event": "a", "data": {"number": %d}, '
                '"created_at": 1799999990.0, "state": "%s"}' % (number, number, state)
            )

        self.rows.update(
            {
                "last_id": "4",
                "endpoint/1": '{"id": 1, "url": "https://a.example/hook", "secret": "key-a", '
                '"events": [], "enabled": true}',
                "delivery/2": old_row(2, "failed"),
                "delivery/3": old_row(3, "waiting"),
                "delivery/4": old_row(4, "waiting"),
            }
        )
        self.use(pause_after=2, first_pause=1_000)
        self.client.answers["a"] = [Stopped(), 500, 500, (500, {"Retry-After": "5000"}), 200]
        with self.assertRaises(Stopped):
            self.sender.run_due()
        self.assertEqual(self.states(2, 3, 4), [FAILED, WAITING, WAITING])
        self.restart()
        self.check({5: [3]})
        self.restart()
        self.check({14: [], 15: [3]})
        self.restart()
        self.check({1_014: [], 1_015: [3]})
        self.restart()
        self.check({6_014: [], 6_015: [3, 4], 20_000: []})
        self.assertEqual(self.states(2, 3, 4), [FAILED, DELIVERED, DELIVERED])

    def test_change_during_a_request_is_kept(self):
        self.use(pause_after=2, first_pause=1_000)
        endpoint = self.endpoint("a")
        self.publish("a", 1)
        self.client.answers["a"] = [500, 500, 500, 200]
        self.client.meanwhile = [lambda: admin.change_secret(self.web_app(), endpoint, "fresh")]
        self.check({0: [1], 10: [1]})
        second = self.client.calls[1]
        signed = hmac.new(b"fresh", second.body, hashlib.sha256).hexdigest()
        self.assertEqual(second.headers["x-signature"], f"sha256={signed}")
        # Both failures were counted, so there is a pause.
        self.check({20: [], 1_009: []})
        # The pause ended at 1010, and support calls resume while the next request is open.
        # That resets the count to 0, so this failure does not start a new pause.
        self.client.meanwhile = [lambda: admin.resume(self.web_app(), endpoint)]
        self.assertEqual(self.run_at(1_010) + self.run_at(1_020), [1, 1])

    def test_new_address_is_not_blamed_for_the_old_one(self):
        self.use(pause_after=2, first_pause=1_000)
        endpoint = self.endpoint("a")
        self.publish("a", 1)
        busy = (503, {"Retry-After": "5000"})
        self.client.answers = {"a": [500, busy], "b": [500, busy], "c": [500, 500, 200]}
        self.check({0: [1]})
        # The old address answers after support has entered the new one.
        self.client.meanwhile = [
            lambda: admin.change_url(self.web_app(), endpoint, "https://b.example/hook")
        ]
        # Accept either an immediate retry on b or waiting one backoff after a's answer.
        sent = self.run_at(10)
        if sent == [1]:
            self.assertEqual(self.run_at(20), [1])
        else:
            self.assertEqual(sent, [1, 1])
        first_b = int(self.client.calls[-1].at - START)
        # b starts at 0 failures, so its first 500 does not pause it; its second 503 does.
        self.check({first_b + 9: [], first_b + 10: [1], first_b + 11: []})
        admin.change_url(self.web_app(), endpoint, "https://c.example/hook")
        # c is due right away and also starts at 0 failures (pauses only after its second 500).
        self.check(
            {
                first_b + 12: [1],
                first_b + 21: [],
                first_b + 22: [1],
                first_b + 32: [],
                first_b + 1_021: [],
                first_b + 1_022: [1],
            }
        )
        self.assertEqual(
            [call.url[8] for call in self.client.calls], ["a", "a", "b", "b", "c", "c", "c"]
        )

    def test_disabled_endpoint_keeps_its_deliveries(self):
        endpoint = self.endpoint("a")
        delivery = self.publish("a", 1)
        self.client.answers["a"] = [500, 200]
        self.check({0: [1]})
        admin.set_enabled(self.web_app(), endpoint, False)
        self.check({10: [], 500: []})
        self.assertEqual(self.states(delivery), [WAITING])
        admin.set_enabled(self.web_app(), endpoint, True)
        self.check({501: [1]})

    def test_removed_endpoint_does_not_stop_the_run(self):
        endpoint = self.endpoint("a")
        self.endpoint("b")
        first, second = self.publish("a", 1), self.publish("a", 2)
        self.client.answers["a"] = [500]
        self.check({0: [1]})
        admin.remove(self.web_app(), endpoint)
        self.publish("b", 3)
        self.check({10: [3]})
        self.assertEqual(self.states(first, second), [FAILED, FAILED])

    def test_endpoint_removed_during_a_request_stays_removed(self):
        endpoint = self.endpoint("a")
        other = self.endpoint("b")
        first, second = self.publish("a", 1), self.publish("a", 2)
        self.client.answers["a"] = [500]
        self.client.meanwhile = [lambda: admin.remove(self.web_app(), endpoint)]
        self.check({0: [1]})
        self.publish("b", 3)
        self.check({10: [3]})
        self.assertEqual([row.id for row in self.web_app().endpoints()], [other])
        self.assertEqual(self.states(first, second), [FAILED, FAILED])

    def test_test_button_works_as_before(self):
        self.use(pause_after=3, first_pause=1_000)
        endpoint = self.endpoint("a")
        self.publish("a", 1)

        def press(seconds):
            """Presses the button. Returns what the customer sees and the time in the request."""
            self.clock.now = START + seconds
            table, calls = dict(self.rows), len(self.client.calls)
            works = ping(self.sender, self.web_app().get_endpoint(endpoint))
            self.assertEqual(self.rows, table)
            [call] = self.client.calls[calls:]
            return works, json.loads(call.body)["time"] - START

        self.client.answers["a"] = [500, 500, (500, {"Retry-After": "5000"}), 500, 200, 500, 200]
        self.check({0: [1], 10: [1]})
        self.assertEqual(press(11), (False, 11))
        # This is the third failure, so now there is a pause.
        self.check({20: [1]})
        self.assertEqual(press(30), (True, 30))
        self.check({40: [], 1_019: [], 1_020: [1], 1_030: []})
        admin.set_enabled(self.web_app(), endpoint, False)
        self.assertEqual(press(1_031), (True, 1_031))
