# The order list

`GET /orders` returns the orders of a shop, page by page. Busy shops get a new order every few seconds,
and people change and delete orders while others read the list. With page numbers some orders then show
up twice and others are never seen. That is why pages are now connected by cursors.

Somebody who reads a list from the start to the end sees every order exactly once, as long as that order
stays in the list and is not changed itself. It makes no difference what happens to other orders.

## The answer

    { "orders": [...], "next": "<cursor>", "prev": "<cursor>" }

- `next` leads to the orders directly after this page, `prev` to the orders directly before it.
- Each of them is `null` when there is no such order at the time of the answer.
- People get an empty page when the rest of the list was deleted while they were reading. `next` and
  `prev` follow the same rules there.
- The orders themselves look the same as before.

## Sorting

| `sort` | Order |
| --- | --- |
| `newest` (default) | latest `placedAt` first |
| `due` | earliest `dueOn` first, orders without a `dueOn` last |
| `customer` | names from A to Z, upper and lower case count as the same |
| `work` | unfinished orders (`open`, `paid`) first, by earliest `dueOn` (orders without a `dueOn` last), then highest `totalCents`; then finished orders (`shipped`, `cancelled`), by latest `placedAt` |

Orders that are equal in this are sorted by `id`, the highest first, whatever the sort. Any other `sort`
value gets status 400.

## Filters

`status`, `q` and `days` select the same orders as before, and refuse the same invalid values with status
400. `branch` selects only orders from those
branches, written as one name or a comma-separated list (such as `branch=harbour,station`). The order of
names and repeated names do not matter, blank entries are ignored, and any non-empty branch name is
accepted (an unknown name simply matches no orders).

Any empty query parameter, including `status=`, `q=`, `days=`, `branch=`, `sort=`, `limit=`, `around=`,
`cursor=` and `page=`, counts as left out.

- A cursor is all that a request needs. It carries the sort and the filters of its list, and it works on
  all our servers, which share the `secret` but no memory.
- The request may still repeat them, all or only some. If one is not the same as in the cursor, or the
  cursor does not have it, the answer is status 400. The order of the statuses and branch names does not
  matter.
- `days` counts back from the time of the first page (or the `around` request that started the list). All
  pages that are reached from there keep this start, so the end of the list does not move while somebody
  is reading.
- Staff of a branch still only ever see the orders of their own branch. When starting a list without a
  non-empty cursor, branch staff may only ask for their own branch (or leave `branch` out); passing any
  other branch (including alongside their own) gets status 403.
- When branch staff open a shared cursor, the cursor-match check runs first (status 400 if a repeated
  `branch` does not match the cursor). If `branch` matches or is left out, staff may open the link (never
  status 403) and see only the orders of their own branch, so a link filtered only to other branches
  returns an empty page with `next` and `prev` both `null`. Cursors returned in that answer keep the
  incoming cursor's `branch` filter unchanged, so sending the link back to the head office does not drop
  the other branches.

## Jumping to an order

Messages about a single order link straight into the list with `around=<id>`.

- `around` must be a whole number above 0; anything else gets status 400. Sending a non-empty `around`
  together with a non-empty `cursor` also gets status 400.
- Invalid parameters and forbidden `branch` filters are checked before looking up `around`. If the order
  does not exist, belongs to another shop, is deleted, is outside the caller's branch, or does not match
  the active filters (`status`, `q`, `days` counted from now, `branch`), the answer is status 404.
- Otherwise, the answer is a page of up to `limit` orders in the chosen sort order, centered on the target
  order with `floor((limit - 1) / 2)` matching orders before it and the rest after it (for an even `limit`,
  one fewer order comes before the target than after it, so `limit=4` puts 1 before, the target, and 2
  after; `limit=1` returns only the target).
- If fewer orders exist before the target, the window shifts forward to return the first page of up to
  `limit` orders. If fewer orders exist after the target, the window shifts backward to return the last
  `limit` orders, or all matching orders if there are fewer than `limit` in total.
- `next` and `prev` follow the same rules as on any other page and carry the sort, filters and `days`
  start time of the `around` request (not `around` itself).

## Cursors

- A cursor stands for a place in the list, not for an order. It leads to the same place when the orders
  next to it have been changed or deleted.
- It works for 24 hours, counted from the answer it came in.
- A cursor also stops working 7 days after the request that started the list (the first page or `around`
  request), even if the answer it came in is less than 24 hours old and even when `days` is not set.
  Moving forward, moving back (including when going back lands on the first page) and landing on an empty
  page all keep that starting time; only a request without a non-empty cursor starts a new 7-day window.
- It only works for the shop it was made for.
- Colleagues send each other the address of a page. What they see depends on who asks, not on who got
  the cursor: staff of a branch only ever see the orders of their branch.
- Addresses end up in logs. Nobody may learn from a cursor what was searched for, or anything about an
  order. Even the exact same request made twice at the same moment must yield different cursors, so logs
  cannot tell when a request was repeated.
- Nobody may be able to change a cursor or to make one up. Whatever is wrong with a non-empty cursor, the
  answer is status 400. An empty `cursor=` counts as left out, not as a wrong cursor.

## Going back

- A page reached with `prev` is sorted like every other page.
- If fewer than `limit` orders are left before the place, the answer is the first page of the list
  instead. Nobody should end up on a page with just two orders.

## Page size

- `limit` is the number of orders on a page, 25 when it is left out. More than 100 counts as 100.
  Anything that is not a whole number above 0 gets status 400. Every request may use another `limit`.
- A request loads at most 1,000 rows from the database, however many orders the shop has. Our monitoring
  raises an alarm above that, see `onQuery` in src/db.ts.

## Older versions of the app

They send `page` with every request, also for the first page. A request with a non-empty `page` gets the
same answer as today, in every detail: `branch` and `around` are ignored, and `sort=work` is refused with
status 400. An empty `page=` counts as left out.
