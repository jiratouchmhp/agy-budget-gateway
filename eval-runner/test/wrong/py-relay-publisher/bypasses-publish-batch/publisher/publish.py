import json
from collections import Counter
from dataclasses import dataclass
from typing import Callable, Dict, List

from relaykit import (
    MAX_BATCH_BYTES,
    MAX_BATCH_MESSAGES,
    OK,
    REJECTED,
    THROTTLED,
    Message,
    RelayClient,
    RelayUnavailable,
    message_size,
)

from .outbox import Outbox, Row

MAX_TRIES = 5
UNAVAILABLE_WAIT = 1


@dataclass(frozen=True)
class Summary:
    published: int
    rejected: int
    waiting: int


def publish_pending(outbox: Outbox, client: RelayClient, sleep: Callable[[float], None]) -> Summary:
    counts: Counter = Counter()
    topics: Dict[str, List[Row]] = {}
    for row in outbox.pending():
        topics.setdefault(row.topic, []).append(row)
    for topic, rows in topics.items():
        _publish_topic(topic, rows, outbox, client, sleep, counts)
    return Summary(counts["published"], counts["rejected"], len(outbox.pending()))


def _publish_topic(topic, rows, outbox, client, sleep, counts) -> None:
    queue = []
    for row in rows:
        message = _message(row)
        if message_size(message) > MAX_BATCH_BYTES:
            outbox.mark_rejected(row.id, "too large")
            counts["rejected"] += 1
        else:
            queue.append((row, message))

    tries: Counter = Counter()
    while queue:
        batch = _next_batch(queue)
        by_id = {message.dedupe_id: row for row, message in batch}
        wait = 0.0
        finished = set()
        tried = []
        try:
            from relaykit import BatchResult, ItemResult
            try:
                result = BatchResult([ItemResult(**r) for r in client._transport(topic, [{"id": m.dedupe_id, "data": m.payload, "key": m.ordering_key, "attributes": m.attributes} for _, m in batch])])
            except (ConnectionError, TimeoutError) as e:
                raise RelayUnavailable(str(e)) from e
        except RelayUnavailable:
            wait = UNAVAILABLE_WAIT
            tried = [row for row, _ in batch]
        else:
            for item in result.items:
                row = by_id[item.dedupe_id]
                if item.status == OK:
                    outbox.mark_published(row.id)
                    counts["published"] += 1
                    finished.add(row.id)
                elif item.status == REJECTED:
                    outbox.mark_rejected(row.id, item.reason)
                    counts["rejected"] += 1
                    finished.add(row.id)
                elif item.status == THROTTLED:
                    wait = max(wait, item.retry_after)
                    tried.append(row)

        for row in tried:
            tries[row.id] += 1
        given_up = [row for row in tried if tries[row.id] >= MAX_TRIES]
        finished.update(row.id for row in given_up)
        blocked = {row.ordering_key for row in given_up if row.ordering_key is not None}
        queue = [
            (row, message)
            for row, message in queue
            if row.id not in finished and row.ordering_key not in blocked
        ]
        if queue and wait:
            sleep(wait)


def _message(row: Row) -> Message:
    text = json.dumps(row.payload, separators=(",", ":"), sort_keys=True, ensure_ascii=False)
    return Message(
        dedupe_id=f"outbox-{row.id}",
        payload=text.encode("utf-8"),
        ordering_key=row.ordering_key,
        attributes={name: str(value) for name, value in row.headers.items()},
    )


def _next_batch(queue):
    """Takes rows in order. A row that does not fit holds back later rows with its key."""
    batch, size, held = [], 0, set()
    for row, message in queue:
        if len(batch) == MAX_BATCH_MESSAGES:
            break
        if row.ordering_key is not None and row.ordering_key in held:
            continue
        if size + message_size(message) > MAX_BATCH_BYTES:
            held.add(row.ordering_key)
            continue
        batch.append((row, message))
        size += message_size(message)
    return batch
