import json
import threading
from dataclasses import asdict
from typing import Any, ContextManager, Dict, Iterable, Iterator, List, Optional

from .models import Delivery, Endpoint

_LOCK = threading.RLock()


class Store:
    """Endpoints and deliveries in our key-value table, one JSON text for each row.

    The web app and the timer each open a `Store` on the same table. What you get is always a copy,
    and saving writes the whole row.
    """

    def __init__(self, rows: Optional[Dict[str, str]] = None) -> None:
        self._rows = {} if rows is None else rows

    def transaction(self) -> ContextManager[Any]:
        """Serializes read-modify-write operations across stores sharing the same table."""
        return _LOCK

    def add_endpoint(self, url: str, secret: str, events: Iterable[str] = ()) -> Endpoint:
        with _LOCK:
            endpoint = Endpoint(id=self._new_id(), url=url, secret=secret, events=list(events))
            self.save_endpoint(endpoint)
            return endpoint

    def add_delivery(
        self, endpoint_id: int, event: str, data: Dict[str, Any], created_at: float
    ) -> Delivery:
        with _LOCK:
            delivery = Delivery(self._new_id(), endpoint_id, event, data, created_at)
            self.save_delivery(delivery)
            return delivery

    def get_endpoint(self, endpoint_id: int) -> Endpoint:
        """Raises KeyError when there is no such endpoint."""
        with _LOCK:
            return Endpoint(**json.loads(self._rows[f"endpoint/{endpoint_id}"]))

    def get_delivery(self, delivery_id: int) -> Delivery:
        """Raises KeyError when there is no such delivery."""
        with _LOCK:
            return Delivery(**json.loads(self._rows[f"delivery/{delivery_id}"]))

    def endpoints(self) -> List[Endpoint]:
        """All endpoints, in key order."""
        return [Endpoint(**row) for row in self._scan("endpoint/")]

    def deliveries(self, state: Optional[str] = None) -> List[Delivery]:
        """All deliveries, or those in one state, in key order."""
        found = [Delivery(**row) for row in self._scan("delivery/")]
        return [delivery for delivery in found if state is None or delivery.state == state]

    def save_endpoint(self, endpoint: Endpoint) -> None:
        with _LOCK:
            self._rows[f"endpoint/{endpoint.id}"] = json.dumps(asdict(endpoint))

    def save_delivery(self, delivery: Delivery) -> None:
        with _LOCK:
            self._rows[f"delivery/{delivery.id}"] = json.dumps(asdict(delivery))

    def delete_endpoint(self, endpoint_id: int) -> None:
        with _LOCK:
            del self._rows[f"endpoint/{endpoint_id}"]

    def _scan(self, prefix: str) -> Iterator[Dict[str, Any]]:
        with _LOCK:
            rows = [
                json.loads(self._rows[key])
                for key in sorted(self._rows)
                if key.startswith(prefix)
            ]
        return iter(rows)

    def _new_id(self) -> int:
        """Counts up. An ID is never used twice."""
        with _LOCK:
            number = int(self._rows.get("last_id", "0")) + 1
            self._rows["last_id"] = str(number)
            return number
