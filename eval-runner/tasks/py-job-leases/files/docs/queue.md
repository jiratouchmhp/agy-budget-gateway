# How the queue behaves

## States

`ready` -> `leased` -> `done`, or back to `ready` after a failure, or `dead` when we give up.
`done` and `dead` are final.

## Claiming

`claim(worker)` hands out one job and leases it for `lease_seconds`.

- A job can be claimed when it is `ready` and its `run_at` is not in the future, or when it is
  `leased` and the lease has run out. A lease has run out as soon as the clock reaches
  `lease_until`.
- The highest `priority` number goes first. Among equals the earliest `run_at` goes first, then
  the lowest `id`.
- Every claim counts as one attempt and gets a new token.
- When a lease runs out, the attempt that held it counts as failed. If that was the last allowed
  attempt, the job becomes `dead` with the error `lease expired` and is not handed out again.
  Otherwise it can be claimed at once, without a waiting time.

## Holding a lease

`heartbeat`, `complete` and `fail` need the token of the current claim. They raise `StaleLease`
and change nothing when the token is not the current one, when the lease has run out, or when the
job is not `leased`.

`heartbeat` makes the lease end `lease_seconds` from now.

## Failing

`fail` sends the job back to `ready` after a waiting time, or makes it `dead` when it has used
`max_attempts`. The waiting time after attempt 1 is `base_delay`, and it doubles with every
further attempt, up to `max_delay`. The last error text is kept on the job.

## Unique keys

`enqueue` with a `unique_key` returns the existing job when an unfinished job has that key. The
existing job is left as it is. Once that job is `done` or `dead`, the key is free again.

## Workers

`Worker.run_once` returns

- `idle` when nothing could be claimed,
- `done` or `failed` after running a handler,
- `lost` when the lease was gone by the time the handler finished or failed. The worker then
  leaves the job alone.

A job without a handler fails with the error `no handler`. Handlers get a copy of the payload, so a
handler that changes it does not affect the next attempt.
