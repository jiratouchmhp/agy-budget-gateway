from .models import Delivery, Endpoint
from .sender import Sender


def ping(sender: Sender, endpoint: Endpoint) -> bool:
    """The "Send test event" button. Tells the customer at once whether the endpoint works."""
    # Never stored, so the ID and the time of creation do not matter.
    test = Delivery(id=0, endpoint_id=endpoint.id, event="ping", data={}, created_at=0)
    return sender.send(endpoint, test)
