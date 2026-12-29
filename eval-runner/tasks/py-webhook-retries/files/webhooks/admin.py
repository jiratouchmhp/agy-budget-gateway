"""What support can do with an endpoint. Runs in the web app."""

from .store import Store


def change_url(store: Store, endpoint_id: int, url: str) -> None:
    endpoint = store.get_endpoint(endpoint_id)
    endpoint.url = url
    store.save_endpoint(endpoint)


def change_secret(store: Store, endpoint_id: int, secret: str) -> None:
    endpoint = store.get_endpoint(endpoint_id)
    endpoint.secret = secret
    store.save_endpoint(endpoint)


def set_enabled(store: Store, endpoint_id: int, enabled: bool) -> None:
    endpoint = store.get_endpoint(endpoint_id)
    endpoint.enabled = enabled
    store.save_endpoint(endpoint)


def remove(store: Store, endpoint_id: int) -> None:
    store.delete_endpoint(endpoint_id)
