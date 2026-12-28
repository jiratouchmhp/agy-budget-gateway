# Publishing the outbox

`publish_pending(outbox, client, sleep)` sends everything that is waiting and returns a `Summary`.

## Messages

- The payload is JSON in UTF-8, without spaces after `,` and `:`, and with sorted keys. Text such as `ü`
  is written as it is, not as an escape.
- `dedupe_id` is `outbox-<row id>`, always the same for a row, so the relay can drop a repeat.
- Row headers become message attributes. The relay takes only text, so other values are turned into
  text with `str()`.

## Order

Rows with the same topic and the same ordering key must be published in row order. A row may never be
published while an earlier row with its topic and key is still waiting. Rows without an ordering key can
go in any order.

## Batches

- A batch has one topic. Fill batches as far as the relay's limits allow, so that we do not make more
  calls than needed.
- A row that is too large for a batch of its own is marked as rejected with the reason `too large` and is
  never sent.

## Results

- Mark a row as published as soon as the relay has confirmed it, before the next call. The job can be
  stopped at any time.
- A row that the relay rejects is marked as rejected with the relay's reason. It does not hold up later
  rows with the same key.
- A throttled row is sent again. Before the next call for that topic, wait for the longest time that a
  throttled row in the last batch asked for.
- When the relay is unavailable, wait one second and send again. We do not know what got through, so
  nothing is marked. This counts as a try for every row in the batch.
- A row gets at most 5 tries in one run. A row that the relay skipped was not tried. After the fifth try
  the row stays waiting for the next run, together with all later rows with the same topic and key.
  There is no wait after the last call for a topic.
- Other errors are not caught.

`Summary` counts the rows that were published and rejected in this run, and those still waiting.
