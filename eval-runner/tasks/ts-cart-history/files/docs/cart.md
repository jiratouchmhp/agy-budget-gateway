# How a cart behaves

A cart has these fields, in this order. Amounts are in cents.

| field | |
| --- | --- |
| `id` | |
| `customer` | `null` until the customer signs in |
| `lines` | each with `sku`, `qty` and `price`, the price of one piece. A new item goes last |
| `coupon` | `code` and `percent`, or `null` |
| `discount` | |
| `total` | the goods minus the discount |

## 1. Events

What happens to a cart is recorded in a list of events, and the cart is worked out from that list.

- `events(id)` returns the list, oldest first. The list only grows. A recorded event is never changed
  or taken out, also not by undo.
- An event is plain JSON data with a `type` and the time `at` from the clock. Beyond that it says what
  its call was about, in any form you like, and nothing about the other lines of the cart. Copies of
  the whole cart made the saved texts too long. Only old texts (section 5) leave us no other way.
- `rebuildCart(events)` returns the cart as a plain object. The result depends on the events alone,
  not on the price list, the coupons or the clock.
- The first part of a list gives the cart as it was at that time. Support uses this to explain a cart
  to the customer.

## 2. Prices and limits

- An item gets its price from the price list when it is put in the cart. That price is locked from
  the time `at` of the call that created the line (`lockedAt`) for 24 hours (`24 * 60 * 60 * 1000`
  ms). Adding more pieces with `add` or `reorder` strictly before `lockedAt + 24` hours keeps the
  locked price (even if the item has left the price list) and does not extend `lockedAt`. At or
  after `lockedAt + 24` hours, `add` or `reorder` refreshes the whole line (existing pieces
  included) to today's price from the price list and starts a new 24-hour window from `at`; if the
  item is missing from the price list, the call is refused and changes nothing. `setQuantity` never
  refreshes a line's price or `lockedAt`, and never reads the price list.
- On a cart (both the live cart and the result of `rebuildCart`), each line still has only `sku`,
  `qty` and `price` (never `lockedAt`). `lockedAt` is ignored when comparing `lines` for undo or
  plugins, but when `undo` restores a line it also restores the `lockedAt` it had in that step (a
  fresh `add` after `remove` starts a new `lockedAt`, even when a plugin re-adds the line during the
  same call — see section 3).
- A coupon keeps every rule it had when it was entered (`percent`, `minGoods`, `skus`, `maxDiscount`
  and `expiresAt`), even if the `coupons` map or its `skus` array changes later.
- A coupon in `coupons` may carry these optional rules:
  - `skus`: the item SKUs the coupon applies to. When present (even as `[]`, which matches no
    lines), `minGoods` and `percent` apply only to matching lines (`Math.round((eligible * percent)
    / 100)`). When omitted, all lines match. Duplicate SKUs are ignored and order does not matter.
  - `minGoods`: the smallest matching-lines total in cents (before discount) at which the coupon may
    be used. Missing or `0` means no minimum. `applyCoupon` refuses the coupon when the matching
    goods are below `minGoods`. If a later change to `lines` brings the matching goods below
    `minGoods`, the coupon comes off as part of that same change, not as a step of its own.
  - `maxDiscount`: the largest discount in cents (a non-negative integer). Missing means no cap; `0`
    caps the discount at `0`.
  - `expiresAt`: milliseconds since 1970 from the clock. Missing means no expiry; `0` expires at
    timestamp `0`. `applyCoupon` refuses the coupon when `now >= expiresAt`. Whenever `add`,
    `setQuantity`, `remove` or `reorder` actually changes `lines` at `at >= expiresAt`, the expired
    coupon comes off as part of that same change, not as a step of its own. Calls that do not change
    `lines` (and `signIn`, `save` and `load`) do not drop an expired coupon.
- Entering a coupon again replaces the current one when `code`, `percent`, `minGoods` (missing and
  `0` are the same), the set of `skus` (omitted differs from `[]`), `maxDiscount` (omitted differs
  from `0`) or `expiresAt` (omitted differs from `0`) differs, and counts as a change to the coupon.
  Otherwise it changes nothing.
- On a cart (both the live cart and the result of `rebuildCart`), `coupon` still has only `code` and
  `percent` (never `minGoods`, `skus`, `maxDiscount` or `expiresAt`), so the payment team's JSON
  does not change.
- `add`, `reorder` and `setQuantity` refuse to bring any targeted item to more than 20 pieces (even
  lowering an old line from 30 to 21 is refused; untouched old lines above 20 stay as they are).
  They also refuse if the resulting total of paid pieces (lines with `price > 0`, using each line's
  price after any refresh in this call, checked on the whole resulting cart for `reorder`) would be
  more than 35 — unless the cart already had more than 35 paid pieces and the call does not increase
  the paid total. Free lines (`price === 0`) do not count toward the 35-piece limit. Old carts above
  either limit stay as they are; `undo` and `rebuildCart` never enforce these limits.

## 3. Undo

- `undo(id)` takes back the last call that changed the lines or the coupon. Both are then exactly as
  they were before that call, with the same prices and in the same order.
- The next `undo` takes back the call before that one, and so on, back to the start of the list. A
  call that was taken back is gone, also when new calls follow. When nothing is left to take back, the
  cart stays as it is.
- One call is one step, also when it adds many items. What a plugin changes while it is told about a
  call belongs to that call and is not a step of its own. This is also true when it is told about an
  `undo`.
- If a call together with the plugin changes it triggered ends with the exact same `lines` and
  `coupon` (including its optional rules from section 2) as right before the call, it is not an undo
  step — the next `undo` skips past it. Recorded events still stay in the list, and the current
  lines keep any updated `lockedAt` from that call (for example, when a plugin re-adds a removed
  line or a line's 24-hour lock refreshes before a plugin restores its old quantity); only the undo
  step is dropped.
- When `undo` runs at time `at`, any candidate step whose coupon has `expiresAt` with
  `at >= expiresAt` drops that expired coupon right away. After that, if the candidate has the exact
  same `lines` and `coupon` (including its optional rules) as the cart has now — whether or not a
  coupon was just dropped — `undo` skips that step and keeps looking back. If no remaining step
  differs, `undo` does nothing and does not call `changed`, though its request id is still used.
- Signing in is not a step. No `undo` signs the customer out.

## 4. Repeated calls

The shop front sends a request id with its calls. When it gets no answer it sends the call again,
sometimes much later.

- A request id counts as used as soon as its call was carried out, also when the call changed nothing.
- A call with a used id does nothing and is never refused. It returns the cart as it is now.
- A call that is refused with an error changes nothing, and its id stays unused.

## 5. Saved carts

- `save(id)` returns a text, and `load(text)` opens the cart again, often in another process. The cart
  comes back with its whole history: undo goes on where it was, and used ids stay used.
- If `load(text)` loads a cart whose `id` is already open, it replaces that cart's history and used
  request ids with the loaded ones. When `text` cannot be parsed or an old line lacks a price for an
  unknown item, `load` throws and leaves the already-open cart untouched.
- Nightly jobs read `customer`, `total` and `savedAt` from the top level of the text.
- Texts from before we had events must still load. They hold the fields of the cart, and also
  - `undo`: the lines and the coupon as they were before each of the last calls, oldest first. Undo goes
    back through them and stops at the oldest one.
  - `requests`: the request ids that were used. They stay used.
- The oldest texts lack some of this. `customer`, `coupon`, `undo` and `requests` can be missing, and so
  can the `price` of a line. Inside `undo`, `coupon` and `price` can be missing too. A line without a
  price gets today's price when it is loaded, and keeps it like any other line. Loading a pre-events
  text never refreshes already-priced lines; their `lockedAt` is `savedAt` when `savedAt` is a
  number (including `0`), or the load time otherwise (both on the cart and inside `undo`). A line
  that lacked a price and got today's price on load gets the load time as its `lockedAt`.

## 6. Plugins

Plugins are written by other teams.

- A plugin gets the cart once per cart id, when it is opened or loaded for the first time, and keeps
  it. Reloading an already-open cart does not call `attach` again for plugins already attached to
  it, only for plugins added with `use` since then. Whenever a plugin looks at its cart — including
  after a reload — it sees the cart as it is at that moment. The same is true for the carts that
  our functions return.
- `Object.keys(cart)`, `{ ...cart }` and `JSON.stringify(cart)` give the same as today. The payment team
  compares the JSON text.
- Only calls change a cart. Plugins may sort or shorten the lists they read, and callers may go on using
  a list they passed in. None of this has an effect on the cart. Editing fields on a returned line,
  coupon or event, or modifying the array returned by `events(id)`, must not change the cart or its
  recorded events either, and `rebuildCart` must not modify the list or events passed to it.
- `changed` is called after each call that changed the lines or the coupon, also after `undo`, in
  the order plugins were added with `use`. Nothing else calls it, such as loading a cart or signing
  in.
- If a plugin changes the cart while `changed` is running, do not start a nested notification right
  away. Finish the current pass in order so later plugins see the updated cart. Then start a new
  pass from the first plugin whenever at least one plugin changed the lines or the coupon during the
  pass. On a later pass of the same call, skip a plugin if the cart's `lines` and `coupon`
  (including its optional rules from section 2) are the same as when that plugin's `changed` last
  finished. Stop after a pass in which no plugin changed the cart. If 10 full passes all change the
  cart, stop and throw an error.
- When a plugin throws (or the 10-pass limit is hit), notification stops right away and the caller
  gets the error. All changes recorded so far stay and the call's request id is used, because the
  shop front will send the call again.
