# Limiter

`new Limiter({ limit, windowMs, clock })` allows `limit` units per key in any stretch of
`windowMs` milliseconds. `clock` returns the current time in milliseconds.

## take(key, cost = 1)

Asks for `cost` units.

- It returns `{ allowed, remaining, retryAfterMs }`.
- The window slides. A unit taken at time t counts until just before t + windowMs. At exactly
  t + windowMs it no longer counts.
- A request is allowed when it fits completely, so a request that brings the total to exactly
  `limit` is allowed. Otherwise it is refused as a whole.
- A refused request uses nothing. Asking again and again does not push the next success back.
- `remaining` is what is left after this call.
- `retryAfterMs` is 0 when allowed. When refused it is the shortest wait after which the same
  request would be allowed if nobody else asks. For a request of several units this can mean
  waiting for more than one earlier request to run out.
- `cost` must be a whole number of at least 1. Anything else, and any cost above `limit`, throws a
  `RangeError` and uses nothing.

## peek(key)

Returns the units left for the key right now. It uses nothing.

## Keys

Each key has its own window. Keys are compared without regard to upper and lower case and
without spaces at the start and end, so `" Acme "` and `"acme"` are the same client.

## Clock

The clock may jump back a little when a server syncs its time. The limiter then acts as if no
time had passed since the latest time it has seen.

## size and sweep()

`size` is the number of keys the limiter holds in memory. `sweep()` drops the keys that have no
units in the window and returns how many it dropped. Asking for a key with `peek` does not add it.
