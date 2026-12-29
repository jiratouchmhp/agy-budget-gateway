import json
from collections import Counter
from dataclasses import dataclass
from typing import Callable, Dict, List, Set, Tuple

from relaykit import (
    MAX_BATCH_BYTES,
    MAX_BATCH_MESSAGES,
    OK,
    REJECTED,
    THROTTLED,
    ItemResult,
    Message,
    RelayClient,
    RelayUnavailable,
    message_size,
)

from .outbox import Outbox, Row

MAX_TRIES = 5
NO_PAUSE = 0.0
UNAVAILABLE_PAUSE = 1.0


@dataclass(frozen=True)
class Summary:
    published: int
    rejected: int
    waiting: int


class _Parcel:
    """One row with the message made from it and the number of times it was tried."""

    def __init__(self, row: Row) -> None:
        self.row_id = row.id
        self.message = Message(
            dedupe_id=f"outbox-{row.id}",
            payload=json.dumps(row.payload, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8"),
            ordering_key=row.ordering_key,
            attributes={name: str(value) for name, value in row.headers.items()},
        )
        self.size = message_size(self.message)
        # Rows in one lane have to stay in order. A row without a key has a lane to itself.
        self.lane: Tuple[str, object] = ("row", row.id) if row.ordering_key is None else ("key", row.ordering_key)
        self.tries = 0


class _TopicRun:
    """Empties the queue of one topic, call by call."""

    def __init__(self, topic: str, outbox: Outbox, client: RelayClient) -> None:
        self.topic = topic
        self.queue: List[_Parcel] = []
        self.counts: Counter = Counter()
        self._outbox = outbox
        self._client = client

    def finish(self, sleep: Callable[[float], None]) -> None:
        pause = self._send_batch()
        while self.queue:
            sleep(pause)
            pause = self._send_batch()

    def _send_batch(self) -> float:
        """Makes one call and records what came of it. Returns the pause to keep before the next call."""
        batch = self._next_batch()
        try:
            result = self._client.publish_batch(self.topic, [parcel.message for parcel in batch])
        except RelayUnavailable:
            for parcel in batch:
                parcel.tries += 1
            pause = UNAVAILABLE_PAUSE
        else:
            pause = self._record(batch, result.items)

        # The rows behind one that is given up in this run have to wait with it.
        stuck = {parcel.lane for parcel in self.queue if parcel.tries >= MAX_TRIES}
        self.queue = [parcel for parcel in self.queue if parcel.lane not in stuck]
        return pause

    def _next_batch(self) -> List[_Parcel]:
        """The first rows that fit. A row that has to wait keeps the rest of its lane out of the batch."""
        batch: List[_Parcel] = []
        room = MAX_BATCH_BYTES
        held: Set[Tuple[str, object]] = set()
        for parcel in self.queue:
            if len(batch) == MAX_BATCH_MESSAGES:
                break
            if parcel.lane in held:
                continue
            if parcel.size > room:
                held.add(parcel.lane)
                continue
            batch.append(parcel)
            room -= parcel.size
        return batch

    def _record(self, batch: List[_Parcel], items: List[ItemResult]) -> float:
        by_id = {parcel.message.dedupe_id: parcel for parcel in batch}
        pause = NO_PAUSE
        for item in items:
            parcel = by_id[item.dedupe_id]
            if item.status == OK:
                self._outbox.mark_published(parcel.row_id)
                self._leave_queue(parcel, "published")
            elif item.status == REJECTED:
                self._outbox.mark_rejected(parcel.row_id, item.reason)
                self._leave_queue(parcel, "rejected")
            elif item.status == THROTTLED:
                parcel.tries += 1
                pause = max(pause, item.retry_after)
        return pause

    def _leave_queue(self, parcel: _Parcel, outcome: str) -> None:
        self.queue.remove(parcel)
        self.counts[outcome] += 1


def publish_pending(outbox: Outbox, client: RelayClient, sleep: Callable[[float], None]) -> Summary:
    counts: Counter = Counter()
    runs: Dict[str, _TopicRun] = {}
    for row in outbox.pending():
        parcel = _Parcel(row)
        if parcel.size > MAX_BATCH_BYTES:
            outbox.mark_rejected(row.id, "too large")
            counts["rejected"] += 1
        else:
            runs.setdefault(row.topic, _TopicRun(row.topic, outbox, client)).queue.append(parcel)
    for run in runs.values():
        run.finish(sleep)
        counts += run.counts
    return Summary(counts["published"], counts["rejected"], waiting=len(outbox.pending()))
