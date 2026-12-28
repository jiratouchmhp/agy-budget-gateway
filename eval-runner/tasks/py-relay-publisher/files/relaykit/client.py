from typing import Callable, List, Sequence

from .errors import BatchTooLarge, RelayUnavailable
from .models import BatchResult, ItemResult, Message

MAX_BATCH_MESSAGES = 10
MAX_BATCH_BYTES = 2048
_OVERHEAD = 32

Transport = Callable[[str, List[dict]], List[dict]]


def message_size(message: Message) -> int:
    """Bytes that a message uses up in a batch."""
    size = _OVERHEAD + len(message.payload) + len(message.dedupe_id.encode("utf-8"))
    size += len((message.ordering_key or "").encode("utf-8"))
    for name, value in message.attributes.items():
        size += len(name.encode("utf-8")) + len(value.encode("utf-8"))
    return size


class RelayClient:
    def __init__(self, transport: Transport) -> None:
        self._transport = transport

    def publish_batch(self, topic: str, messages: Sequence[Message]) -> BatchResult:
        """Publishes up to MAX_BATCH_MESSAGES messages of together at most MAX_BATCH_BYTES.

        Messages with the same ordering key are handled in the order given. When one of them is
        throttled or rejected, the later ones with that key are SKIPPED: the relay did not look at
        them, and they have to be sent again. Failures do not raise, look at each item.

        A dedupe_id that was already published returns OK and is not published twice.
        """
        if not messages:
            raise ValueError("a batch needs at least one message")
        if len(messages) > MAX_BATCH_MESSAGES:
            raise BatchTooLarge(f"{len(messages)} messages")
        size = sum(message_size(message) for message in messages)
        if size > MAX_BATCH_BYTES:
            raise BatchTooLarge(f"{size} bytes")
        wire = [
            {
                "id": message.dedupe_id,
                "data": message.payload,
                "key": message.ordering_key,
                "attributes": message.attributes,
            }
            for message in messages
        ]
        try:
            replies = self._transport(topic, wire)
        except (ConnectionError, TimeoutError) as error:
            raise RelayUnavailable(str(error)) from error
        return BatchResult([ItemResult(**reply) for reply in replies])
