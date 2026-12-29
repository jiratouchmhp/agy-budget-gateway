import json
from typing import Any, Callable, Dict, List

from .client import HttpClient, NetworkError
from .models import DELIVERED, FAILED, WAITING, Delivery, Endpoint
from .settings import Settings
from .signing import sign
from .store import Store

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

    def publish(self, event: str, data: Dict[str, Any]) -> List[int]:
        """Stores a delivery for every enabled endpoint that wants the event. Returns their IDs."""
        ids = []
        for endpoint in self._store.endpoints():
            if endpoint.enabled and (not endpoint.events or event in endpoint.events):
                delivery = self._store.add_delivery(endpoint.id, event, data, self._clock())
                ids.append(delivery.id)
        return ids

    def run_due(self) -> None:
        """Called by the timer every five seconds."""
        for delivery in self._store.deliveries(WAITING):
            endpoint = self._store.get_endpoint(delivery.endpoint_id)
            delivery.state = DELIVERED if self.send(endpoint, delivery) else FAILED
            self._store.save_delivery(delivery)

    def send(self, endpoint: Endpoint, delivery: Delivery) -> bool:
        """Makes one request and tells whether the endpoint took it."""
        content = {
            "id": delivery.id,
            "event": delivery.event,
            "time": int(self._clock()),
            "data": delivery.data,
        }
        body = json.dumps(content).encode("utf-8")
        headers = {
            "Content-Type": "application/json",
            "Webhook-Id": str(delivery.id),
            "X-Signature": sign(endpoint.secret, body),
        }
        try:
            response = self._client.post(endpoint.url, body, headers, timeout=TIMEOUT)
        except NetworkError:
            return False
        return 200 <= response.status < 300
