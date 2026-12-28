from dataclasses import dataclass
from typing import Callable

from relaykit import RelayClient

from .outbox import Outbox


@dataclass(frozen=True)
class Summary:
    published: int
    rejected: int
    waiting: int


def publish_pending(outbox: Outbox, client: RelayClient, sleep: Callable[[float], None]) -> Summary:
    raise NotImplementedError
