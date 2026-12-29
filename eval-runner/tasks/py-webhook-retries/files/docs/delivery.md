# How webhooks are delivered

`Sender.publish` stores one delivery for every enabled endpoint that wants the event. A timer calls
`Sender.run_due` every five seconds to send what is due, one request after the other. Names such as
`first_wait` are settings in `webhooks/settings.py`. All times are in seconds.

## States

A delivery is `waiting` until it is `delivered`, or until we give up on it and it is `failed`. There are
no other states, because the settings page and a report of the sales team read them.

## Order

- An endpoint gets its deliveries in the order in which they were published. A delivery that has to wait
  holds back all later ones for the same endpoint, but none for other endpoints.
- A run looks at the clock and at the table again before every request, because both can change while a
  request is open. It ends when nothing is due.
- Some endpoints need half a minute to answer. The timer then starts a second run in another thread while
  the first one is still busy. The second run does not wait for the first. It leaves out the endpoint with
  the open request and does the rest. No delivery is sent twice because of this.

## Answers

- 2xx: The delivery is `delivered`.
- 4xx, except 408 and 429: The endpoint refuses the delivery. We give up on it at once.
- Everything else, also 3xx and `NetworkError`: The attempt failed, and we try again later.

Any other exception from the client is a bug on our side. It goes up to the caller of `run_due`. The
delivery stays as it was, and the next run sends it again.

## When the next attempt starts

The next attempt starts when all of these are over:

- **The waiting time of the delivery.** It is `first_wait` after the first failed attempt and doubles with
  every further one, up to `max_wait`.
- **The time the endpoint asked for.** Any answer other than 2xx can have a `Retry-After` header, with
  whole seconds or with a date such as `Fri, 15 Jan 2027 08:30:00 GMT`. Until then the endpoint gets no
  request at all, whichever delivery is next. We wait at most `max_retry_after` because of it, and we
  ignore a value that we cannot read.
- **The pause of the endpoint.** See below.

Waiting times and pauses begin when the answer arrives or the request fails, not when it was sent. That
includes `Retry-After` given as whole seconds.

## Pauses

An endpoint that keeps failing gets a pause, so that we do not flood its logs and ours.

- For every endpoint we count failures in a row, over all its deliveries. A refused delivery counts too.
  A 2xx sets the count back to 0. A 429 leaves the count as it is and never starts a pause, because that
  endpoint works and is only busy.
- When a failure brings the count to `pause_after`, the endpoint is paused for `first_pause`. The pause
  does not change the count, so every further failure starts another pause, twice as long as the one
  before, up to `max_pause`.
- Events published during a pause are stored and wait like all others.
- Support can end a pause with `resume(store, endpoint_id)`, a new function in `webhooks/admin.py`. The
  count goes back to 0 and the oldest waiting delivery is due at once, whatever its waiting time. A
  `Retry-After` time still holds. Calling `resume` when no pause is active (for example, right after a
  pause has ended) still resets the count to 0 and makes the oldest waiting delivery due at once.

## Giving up

- We give up on a delivery after `max_attempts` attempts.
- No attempt starts later than `max_age` after the event was published. When an attempt fails and the next
  one could only start after that, we give up on the delivery at once, so that it does not hold back others
  for nothing. A delivery whose turn comes too late is given up without a request.
- The waiting time belongs to the delivery. The next one does not take it over.

## Requests

- All attempts of a delivery have the same body, byte for byte, and the same `Webhook-Id`. Customers use
  this to drop repeats. `time` in the body is when the event was published, in whole seconds, rounded down.
- The new header `Webhook-Signature` has the form `t=<time>,v1=<signature>`. `<time>` is when this attempt
  starts, in whole seconds, rounded down. `<signature>` is the HMAC-SHA256 of `<time>.<body>` with the
  secret of the endpoint, in hex. Customers refuse requests with an old time.
- `X-Signature` stays as it is, because many customers still check it.

## Restarts and changes

- We restart the timer with every release. A new `Sender` on the same table goes on where the old one
  stopped: waiting times, counts and pauses are still there, and a request that was open is made again.
  Do not hold an open request back with a lock or lease in the table across restarts: the new `Sender`
  tries it again as soon as it runs. Deliveries that were stored before this change have to go out as well.
- Support can change or remove an endpoint at any time, also while a request to it is open. What they did
  must not get lost, and it counts from the next request on.
- The count, the pause and the `Retry-After` time belong to the address. When support enters a new one with
  `change_url`, all three are gone and the oldest waiting delivery is due at once. An answer that still
  comes from the old address changes only its delivery.
- A disabled endpoint gets no requests. Its deliveries keep waiting until it is enabled again.
- When an endpoint is removed, we give up on its waiting deliveries.
- The test button (`webhooks/ping.py`) works as it does today. It sends one request at once, whatever state
  the endpoint is in, and changes nothing in the table.
