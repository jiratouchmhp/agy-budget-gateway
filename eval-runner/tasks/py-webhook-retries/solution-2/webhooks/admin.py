"""What support can do with an endpoint. Runs in the web app."""

from .models import FAILED, WAITING
from .store import Store


def _clear_oldest_waiting(store: Store, endpoint_id: int) -> None:
    waiting = [d for d in store.deliveries(WAITING) if d.endpoint_id == endpoint_id]
    if not waiting:
        return
    oldest = min(waiting, key=lambda delivery: delivery.id)
    if oldest.next_attempt_at is not None:
        oldest.next_attempt_at = None
        store.save_delivery(oldest)


def change_url(store: Store, endpoint_id: int, url: str) -> None:
    with store.transaction():
        endpoint = store.get_endpoint(endpoint_id)
        if endpoint.url == url:
            return
        endpoint.url = url
        endpoint.url_version += 1
        endpoint.failures = 0
        endpoint.paused_until = None
        endpoint.retry_after_until = None
        store.save_endpoint(endpoint)
        _clear_oldest_waiting(store, endpoint_id)


def change_secret(store: Store, endpoint_id: int, secret: str) -> None:
    with store.transaction():
        endpoint = store.get_endpoint(endpoint_id)
        endpoint.secret = secret
        store.save_endpoint(endpoint)


def set_enabled(store: Store, endpoint_id: int, enabled: bool) -> None:
    with store.transaction():
        endpoint = store.get_endpoint(endpoint_id)
        endpoint.enabled = enabled
        store.save_endpoint(endpoint)


def resume(store: Store, endpoint_id: int) -> None:
    with store.transaction():
        endpoint = store.get_endpoint(endpoint_id)
        endpoint.failures = 0
        endpoint.paused_until = None
        store.save_endpoint(endpoint)
        _clear_oldest_waiting(store, endpoint_id)


def remove(store: Store, endpoint_id: int) -> None:
    with store.transaction():
        store.delete_endpoint(endpoint_id)
        for delivery in store.deliveries(WAITING):
            if delivery.endpoint_id == endpoint_id:
                delivery.state = FAILED
                delivery.next_attempt_at = None
                store.save_delivery(delivery)
