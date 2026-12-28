"""Client for the message relay. See client.py for limits and guarantees."""

from .client import MAX_BATCH_BYTES, MAX_BATCH_MESSAGES, RelayClient, message_size
from .errors import BatchTooLarge, RelayError, RelayUnavailable
from .models import OK, REJECTED, SKIPPED, THROTTLED, BatchResult, ItemResult, Message

__all__ = [
    "BatchResult",
    "BatchTooLarge",
    "ItemResult",
    "MAX_BATCH_BYTES",
    "MAX_BATCH_MESSAGES",
    "Message",
    "OK",
    "REJECTED",
    "RelayClient",
    "RelayError",
    "RelayUnavailable",
    "SKIPPED",
    "THROTTLED",
    "message_size",
]
