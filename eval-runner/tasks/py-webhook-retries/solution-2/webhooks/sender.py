from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
import json
import math
import threading
from typing import Any, Callable, Dict, List, Optional, Set, Tuple

from .client import HttpClient, NetworkError, Response
from .models import DELIVERED, FAILED, WAITING, Delivery, Endpoint
from .settings import Settings
from .signing import sign, sign_webhook
from .store import Store

TIMEOUT = 30
_EPOCH = datetime(1970, 1, 1, tzinfo=timezone.utc)


def _backoff(first: float, maximum: float, step: int) -> float:
    if first <= 0 or maximum <= 0:
        return 0.0
    wait = float(first)
    limit = float(maximum)
    for _ in range(step):
        if wait >= limit:
            return limit
        wait *= 2.0
    return min(wait, limit)


def _max_time(first: Optional[float], second: Optional[float]) -> Optional[float]:
    if first is None:
        return second
    if second is None:
        return first
    return max(first, second)


def _due_at(endpoint: Endpoint, delivery: Delivery) -> Optional[float]:
    return _max_time(
        delivery.next_attempt_at,
        _max_time(endpoint.paused_until, endpoint.retry_after_until),
    )


def _parse_retry_after(
    headers: Dict[str, str], now: float, max_retry_after: float
) -> Optional[float]:
    if max_retry_after <= 0:
        return None
    raw: Optional[str] = None
    for name, value in headers.items():
        if name.lower() == "retry-after":
            raw = value
            break
    if not isinstance(raw, str):
        return None
    value = raw.strip()
    if not value:
        return None
    if value.isascii() and value.isdigit():
        digits = value.lstrip("0")
        if not digits:
            return None
        if len(digits) > 300:
            delay = float(max_retry_after)
        else:
            seconds = int(digits)
            delay = float(max_retry_after) if seconds > max_retry_after else float(seconds)
        return now + delay
    try:
        parsed = parsedate_to_datetime(value)
    except (TypeError, ValueError, OverflowError):
        return None
    if parsed.tzinfo is None:
        parts = value.split()
        is_asctime = len(parts) == 5 and len(parts[4]) == 4 and parts[4].isascii() and parts[4].isdigit()
        if not (value.endswith("-0000") or is_asctime):
            return None
        parsed = parsed.replace(tzinfo=timezone.utc)
    target = (parsed - _EPOCH).total_seconds()
    delay = target - now
    if delay <= 0:
        return None
    if delay > max_retry_after:
        return now + float(max_retry_after)
    return target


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
        self._lock = threading.Lock()
        self._in_flight: Set[int] = set()

    def publish(self, event: str, data: Dict[str, Any]) -> List[int]:
        """Stores a delivery for every enabled endpoint that wants the event. Returns their IDs."""
        created_at = self._clock()
        ids = []
        with self._store.transaction():
            for endpoint in self._store.endpoints():
                if endpoint.enabled and (not endpoint.events or event in endpoint.events):
                    delivery = self._store.add_delivery(endpoint.id, event, data, created_at)
                    ids.append(delivery.id)
        return ids

    def run_due(self) -> None:
        """Called by the timer every five seconds."""
        while True:
            now = self._clock()
            claimed = self._claim_next(now)
            if claimed is None:
                return
            endpoint, delivery = claimed
            try:
                response = self._send_once(endpoint, delivery, now)
                is_success = response is not None and 200 <= response.status < 300
                finished_at = now if is_success else self._clock()
                self._record_result(endpoint, delivery, response, finished_at)
            finally:
                with self._lock:
                    self._in_flight.discard(endpoint.id)

    def send(self, endpoint: Endpoint, delivery: Delivery) -> bool:
        """Makes one request and tells whether the endpoint took it."""
        now = self._clock()
        response = self._send_once(endpoint, delivery, now, event_time=now)
        return response is not None and 200 <= response.status < 300

    def _send_once(
        self,
        endpoint: Endpoint,
        delivery: Delivery,
        started_at: float,
        event_time: Optional[float] = None,
    ) -> Optional[Response]:
        content = {
            "id": delivery.id,
            "event": delivery.event,
            "time": math.floor(delivery.created_at if event_time is None else event_time),
            "data": delivery.data,
        }
        body = json.dumps(content).encode("utf-8")
        headers = {
            "Content-Type": "application/json",
            "Webhook-Id": str(delivery.id),
            "X-Signature": sign(endpoint.secret, body),
            "Webhook-Signature": sign_webhook(endpoint.secret, math.floor(started_at), body),
        }
        try:
            return self._client.post(endpoint.url, body, headers, timeout=TIMEOUT)
        except NetworkError:
            return None

    def _claim_next(self, now: float) -> Optional[Tuple[Endpoint, Delivery]]:
        with self._store.transaction():
            endpoints = {endpoint.id: endpoint for endpoint in self._store.endpoints()}
            by_endpoint: Dict[int, List[Delivery]] = {}
            for delivery in self._store.deliveries(WAITING):
                by_endpoint.setdefault(delivery.endpoint_id, []).append(delivery)

            best_key: Optional[Tuple[float, int]] = None
            best_pair: Optional[Tuple[Endpoint, Delivery]] = None

            with self._lock:
                for endpoint_id, waiting in by_endpoint.items():
                    if endpoint_id in self._in_flight:
                        continue
                    endpoint = endpoints.get(endpoint_id)
                    if endpoint is None:
                        for delivery in waiting:
                            delivery.state = FAILED
                            delivery.next_attempt_at = None
                            self._store.save_delivery(delivery)
                        continue
                    if not endpoint.enabled:
                        continue

                    waiting.sort(key=lambda delivery: delivery.id)
                    for delivery in waiting:
                        due = _due_at(endpoint, delivery)
                        if due is not None and now < due:
                            break
                        if (
                            delivery.attempts >= self._settings.max_attempts
                            or now > delivery.created_at + self._settings.max_age
                        ):
                            delivery.state = FAILED
                            delivery.next_attempt_at = None
                            self._store.save_delivery(delivery)
                            continue
                        key = (delivery.created_at if due is None else due, delivery.id)
                        if best_key is None or key < best_key:
                            best_key = key
                            best_pair = (endpoint, delivery)
                        break

                if best_pair is not None:
                    self._in_flight.add(best_pair[0].id)
            return best_pair

    def _record_result(
        self,
        sent_endpoint: Endpoint,
        sent_delivery: Delivery,
        response: Optional[Response],
        finished_at: float,
    ) -> None:
        is_success = response is not None and 200 <= response.status < 300
        with self._store.transaction():
            try:
                delivery = self._store.get_delivery(sent_delivery.id)
            except KeyError:
                return
            try:
                endpoint: Optional[Endpoint] = self._store.get_endpoint(sent_endpoint.id)
            except KeyError:
                endpoint = None

            delivery.attempts += 1
            if endpoint is None:
                delivery.state = DELIVERED if is_success else FAILED
                delivery.next_attempt_at = None
                self._store.save_delivery(delivery)
                return

            same_address = (
                endpoint.url == sent_endpoint.url
                and endpoint.url_version == sent_endpoint.url_version
            )

            if is_success:
                delivery.state = DELIVERED
                delivery.next_attempt_at = None
                self._store.save_delivery(delivery)
                if same_address:
                    endpoint.failures = 0
                    endpoint.paused_until = None
                    endpoint.retry_after_until = None
                    self._store.save_endpoint(endpoint)
                return

            is_refused = (
                response is not None
                and 400 <= response.status < 500
                and response.status not in (408, 429)
            )
            is_rate_limited = response is not None and response.status == 429

            if same_address:
                if not is_rate_limited:
                    endpoint.failures += 1
                    if (
                        self._settings.pause_after > 0
                        and endpoint.failures >= self._settings.pause_after
                    ):
                        pause = _backoff(
                            self._settings.first_pause,
                            self._settings.max_pause,
                            endpoint.failures - self._settings.pause_after,
                        )
                        endpoint.paused_until = _max_time(
                            endpoint.paused_until, finished_at + pause
                        )
                if response is not None:
                    retry_after = _parse_retry_after(
                        response.headers, finished_at, self._settings.max_retry_after
                    )
                    if retry_after is not None:
                        endpoint.retry_after_until = _max_time(
                            endpoint.retry_after_until, retry_after
                        )
                self._store.save_endpoint(endpoint)

            if is_refused or delivery.attempts >= self._settings.max_attempts:
                delivery.state = FAILED
                delivery.next_attempt_at = None
            else:
                wait = _backoff(
                    self._settings.first_wait,
                    self._settings.max_wait,
                    delivery.attempts - 1,
                )
                delivery.next_attempt_at = finished_at + wait
                earliest = (
                    _due_at(endpoint, delivery) if same_address else delivery.next_attempt_at
                )
                if earliest is not None and earliest > delivery.created_at + self._settings.max_age:
                    delivery.state = FAILED
                    delivery.next_attempt_at = None
                else:
                    delivery.state = WAITING
            self._store.save_delivery(delivery)
