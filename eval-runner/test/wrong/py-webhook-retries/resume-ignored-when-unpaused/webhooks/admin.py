"""What support can do with an endpoint. Runs in the web app."""

from .models import WAITING
from .store import Store


def change_url(store: Store, endpoint_id: int, url: str) -> None:
    """A new address starts afresh. What we know about the old one does not hold for it."""
    endpoint = store.get_endpoint(endpoint_id)
    endpoint.url = url
    endpoint.failures = 0
    endpoint.paused_until = 0
    endpoint.not_before = 0
    store.save_endpoint(endpoint)
    _make_oldest_due(store, endpoint_id)


def change_secret(store: Store, endpoint_id: int, secret: str) -> None:
    endpoint = store.get_endpoint(endpoint_id)
    endpoint.secret = secret
    store.save_endpoint(endpoint)


def set_enabled(store: Store, endpoint_id: int, enabled: bool) -> None:
    endpoint = store.get_endpoint(endpoint_id)
    endpoint.enabled = enabled
    store.save_endpoint(endpoint)


def resume(store: Store, endpoint_id: int) -> None:
    """Ends a pause, for a customer who has repaired the endpoint."""
    endpoint = store.get_endpoint(endpoint_id)
    if not endpoint.paused_until:
        return
    endpoint.failures = 0
    endpoint.paused_until = 0
    store.save_endpoint(endpoint)
    _make_oldest_due(store, endpoint_id)


def remove(store: Store, endpoint_id: int) -> None:
    store.delete_endpoint(endpoint_id)


def _make_oldest_due(store: Store, endpoint_id: int) -> None:
    waiting = [d for d in store.deliveries(WAITING) if d.endpoint_id == endpoint_id]
    if waiting:
        oldest = min(waiting, key=lambda d: d.id)
        oldest.next_at = 0
        store.save_delivery(oldest)
