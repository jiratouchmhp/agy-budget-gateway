from typing import Dict

from .models import DELIVERED, FAILED, WAITING
from .store import Store


def overview(store: Store, endpoint_id: int) -> Dict[str, int]:
    """How many deliveries of an endpoint are in each state. Shown on the settings page."""
    counts = {WAITING: 0, DELIVERED: 0, FAILED: 0}
    for delivery in store.deliveries():
        if delivery.endpoint_id == endpoint_id:
            counts[delivery.state] += 1
    return counts
