import json
import threading
from dataclasses import replace
from typing import Any, Callable, Dict, List, Optional, Set, Tuple

from .client import HttpClient, NetworkError, Response
from .models import DELIVERED, FAILED, WAITING, Delivery, Endpoint
from .settings import Settings
from .signing import sign, sign_with_time
from .store import Store
from .waits import doubled, retry_after_time

TIMEOUT = 30


class Sender:
    def __init__(
        self,
        store: Store,
        client: HttpClient,
        clock: Callable[[], float],
        settings: Settings = Settings(),
    ) -> None:
        self._store = store
        self._client = client
        self._clock = clock
        self._settings = settings
        # Endpoints with an open request. Only in memory, so a restart forgets them.
        self._busy: Set[int] = set()
        self._lock = threading.Lock()
        self._running = threading.Lock()

    def publish(self, event: str, data: Dict[str, Any]) -> List[int]:
        """Stores a delivery for every enabled endpoint that wants the event. Returns their IDs."""
        ids = []
        for endpoint in self._store.endpoints():
            if endpoint.enabled and (not endpoint.events or event in endpoint.events):
                delivery = self._store.add_delivery(endpoint.id, event, data, self._clock())
                ids.append(delivery.id)
        return ids

    def run_due(self) -> None:
        """Called by the timer every five seconds, also while an earlier run is still busy."""
        # The timer calls us again in five seconds.
        if not self._running.acquire(blocking=False):
            return
        try:
            self._send_all_due()
        finally:
            self._running.release()

    def _send_all_due(self) -> None:
        while True:
            found = self._take_next()
            if found is None:
                return
            endpoint, delivery = found
            try:
                self._attempt(endpoint, delivery)
            finally:
                with self._lock:
                    self._busy.discard(endpoint.id)

    def send(self, endpoint: Endpoint, delivery: Delivery) -> bool:
        """Makes one request outside the queue and tells whether the endpoint took it."""
        # The test button does not say when its event happened. It happens now.
        now = self._clock()
        return _is_success(self._request(endpoint, replace(delivery, created_at=now)))

    def _take_next(self) -> Optional[Tuple[Endpoint, Delivery]]:
        """Finds a delivery that is due and marks its endpoint as busy."""
        with self._lock:
            now = self._clock()
            endpoints = {endpoint.id: endpoint for endpoint in self._store.endpoints()}
            closed = set(self._busy)
            # The table sorts its keys as text: 10 comes before 9.
            for delivery in sorted(self._store.deliveries(WAITING), key=lambda d: d.id):
                if delivery.endpoint_id in closed:
                    continue
                endpoint = endpoints.get(delivery.endpoint_id)
                if endpoint is None:
                    self._give_up(delivery)
                elif not endpoint.enabled or now < _open_from(endpoint):
                    closed.add(endpoint.id)
                elif now > self._deadline(delivery):
                    self._give_up(delivery)
                elif now < delivery.next_at:
                    closed.add(endpoint.id)
                else:
                    self._busy.add(endpoint.id)
                    return endpoint, delivery
            return None

    def _attempt(self, target: Endpoint, delivery: Delivery) -> None:
        response = self._request(target, delivery)
        now = self._clock()
        # Support may have changed or removed the endpoint while the request was open.
        endpoint = self._find(target.id)
        if endpoint is not None and endpoint.url == target.url:
            self._update_endpoint(endpoint, response, now)
            self._store.save_endpoint(endpoint)
        self._update_delivery(delivery, endpoint, response, now)
        self._store.save_delivery(delivery)

    def _find(self, endpoint_id: int) -> Optional[Endpoint]:
        try:
            return self._store.get_endpoint(endpoint_id)
        except KeyError:
            return None

    def _update_endpoint(
        self, endpoint: Endpoint, response: Optional[Response], now: float
    ) -> None:
        if _is_success(response):
            endpoint.failures = 0
            return
        settings = self._settings
        if response is not None:
            endpoint.not_before = retry_after_time(response.headers, now, settings.max_retry_after)
            if response.status == 429:
                return
        endpoint.failures += 1
        extra = endpoint.failures - settings.pause_after
        if extra >= 0:
            pause = doubled(settings.first_pause, extra, settings.max_pause)
            endpoint.paused_until = now + pause

    def _update_delivery(
        self,
        delivery: Delivery,
        endpoint: Optional[Endpoint],
        response: Optional[Response],
        now: float,
    ) -> None:
        if _is_success(response):
            delivery.state = DELIVERED
            return
        settings = self._settings
        delivery.attempts += 1
        wait = doubled(settings.first_wait, delivery.attempts - 1, settings.max_wait)
        delivery.next_at = now + wait
        if (
            endpoint is None
            or _is_refusal(response)
            or delivery.attempts >= settings.max_attempts
            or max(delivery.next_at, _open_from(endpoint)) > self._deadline(delivery)
        ):
            delivery.state = FAILED

    def _deadline(self, delivery: Delivery) -> float:
        return delivery.created_at + self._settings.max_age

    def _give_up(self, delivery: Delivery) -> None:
        delivery.state = FAILED
        self._store.save_delivery(delivery)

    def _request(self, endpoint: Endpoint, delivery: Delivery) -> Optional[Response]:
        """Makes one request. None means that there was no answer."""
        content = {
            "id": delivery.id,
            "event": delivery.event,
            "time": int(delivery.created_at),
            "data": delivery.data,
        }
        body = json.dumps(content).encode("utf-8")
        headers = {
            "Content-Type": "application/json",
            "Webhook-Id": str(delivery.id),
            "Webhook-Signature": sign_with_time(endpoint.secret, body, int(self._clock())),
            "X-Signature": sign(endpoint.secret, body),
        }
        try:
            return self._client.post(endpoint.url, body, headers, timeout=TIMEOUT)
        except NetworkError:
            return None


def _is_success(response: Optional[Response]) -> bool:
    return response is not None and 200 <= response.status < 300


def _is_refusal(response: Optional[Response]) -> bool:
    return (
        response is not None and 400 <= response.status < 500 and response.status not in (408, 429)
    )


def _open_from(endpoint: Endpoint) -> float:
    """When the endpoint can get requests again."""
    return max(endpoint.paused_until, endpoint.not_before)
