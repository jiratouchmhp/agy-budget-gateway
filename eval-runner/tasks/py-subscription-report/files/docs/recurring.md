# Monthly recurring revenue

`recurring_revenue(conn, start_month, end_month)` reports every month from `start_month` through
`end_month`, both included, written as `YYYY-MM`. It returns a list of `MonthRow` values sorted by
`month` and then `region`.

Every numeric field on `MonthRow` must be a plain Python `int`. Leave the database tables, rows,
and `conn.row_factory` unchanged, and do not assume what `conn.row_factory` is set to (callers may
pass a connection with `sqlite3.Row` or a custom factory).

## 1. Which rows

- If `start_month` is after `end_month`, return an empty list.
- A region is included in the report when, for at least one real customer `c` (`is_internal = 0`),
  it is `c.region`, or the winning `region_transfers.region` of `c` on some local day `d` strictly
  before `c`'s merge day (if `c` is ever merged away; see section 2), ignoring transfer rows
  shadowed on the same local day by a later row, and regardless of whether `d` falls inside
  `start_month..end_month`. If there are no real customers, return an empty list.
- Every included region gets one row for every month in the range, even when nothing happened
  (including a region whose customers have no subscriptions yet, moved away, or merged away). All
  counts and amounts are then 0.
- Internal customers (`is_internal = 1`) never count anywhere, their region transfers do not add
  regions, and missing exchange rates on their data are ignored.

## 2. Local days, merges, regions, plans, trials, and cancellations

All timestamps in the database are UTC (`YYYY-MM-DDTHH:MM:SSZ`). Each customer has a fixed offset
`utc_offset_minutes`. A timestamp's **local day** is the calendar date after adding that offset to
the UTC timestamp. Every timestamp on a customer's own `subscriptions`, `subscription_plans`,
`subscription_discounts`, `pauses`, `invoices`, `refunds`, and `region_transfers` rows always
converts using that original customer's `utc_offset_minutes`, even after a merge.

### Customer merges and regions

`customer_merges` records when one real customer (`source_customer_id`) is merged into another real
customer (`target_customer_id`). Merge rows form no cycles and only appear between real customers
(`is_internal = 0`). A merge row's **merge day** is the local day of `merged_at` using
`target_customer_id`'s `utc_offset_minutes`.

For any real customer `c` and calendar date `d`, the **effective owner** `owner(c, d)` is found by
repeatedly following the outgoing merge row from the current customer while that row's merge day is
`<= d` (this handles chained merges, even when an outer merge happened earlier than an inner one).

For a live customer `c` and local day `d`, `c`'s **own active region** comes from the winning
`region_transfers` row of `c` with `local_day(effective_at) <= d` (choosing the latest
`effective_at`, then the highest `id` on a tie), or `c.region` if no such row exists. For any
customer `c` (merged or not), the **active region** on calendar date `d` is `owner(c, d)`'s own
active region on `d`.

### Subscriptions and contract-year terms

For a subscription (with original customer `orig_c`) on a local calendar day `d`:

- **Open**: `local_day(started_at) <= d`, and either `canceled_at` is `NULL` or
  `d < local_day(canceled_at)`. The cancellation day itself is not covered, so a subscription
  started and canceled on the same local day covers 0 days.
- **In trial**: `trial_ends_at` is not `NULL` and `d < local_day(trial_ends_at)`. Billing begins on
  `local_day(trial_ends_at)`. A subscription canceled on or before `local_day(trial_ends_at)` never
  has any billable days.
- **Active plan row**: the row in `subscription_plans` for that subscription whose local day of
  `effective_at` is `<= d`, choosing the latest `effective_at` and then the highest `id` on a tie.
  When several rows share the same local day, only that winning row applies on that day. A row
  with `effective_at` before `started_at` takes effect on `local_day(started_at)`. If no plan row
  has `local_day(effective_at) <= d`, no plan is in force on `d`.
- **Plan term**: for a `month` plan row, the whole row is one term (`k = 0`) anchored at
  `eff_day = local_day(effective_at)`. For a `year` plan row, the row is split into separate
  contract-year terms `k = 0, 1, 2, ...` covering `[anniv(k), anniv(k + 1))`, where `anniv(k)` adds
  `k` calendar years to the original `eff_day`, clamping February 29 to February 28 in non-leap
  years (so a row anchored on `2024-02-29` has anniversaries `2025-02-28`, `2026-02-28`,
  `2027-02-28`, and `2028-02-29`). Each term `(plan row, k)` has anchor day `anniv(k)`.
- **Billable**: the subscription is open on `d`, not in trial, has an active plan row whose
  discounted list price `net_list_cents` (section 3) is `> 0` in the plan's own currency (before
  conversion), and is not **paused** on `d` (section 5).

A subscription's active plan row keeps updating during trials and pauses, so an upgrade recorded
during a trial or pause is the row in force when billing starts or resumes. A subscription with no
rows in `subscription_plans` simply has 0 billable days.

## 3. Discounts

Walk each subscription's local days `d` in chronological order (including months before
`start_month`). A row in `subscription_discounts` is **eligible** on day `d` when
`local_day(starts_at) <= d`, either `ends_at` is `NULL` or `d < local_day(ends_at)`, and either
`max_used_days` is `NULL` or the discount has been consumed on strictly fewer than `max_used_days`
earlier days (so `max_used_days = 0` is never eligible). A discount started and ended on the same
local day covers 0 days. Trials and pauses do not shift `ends_at`.

Only when the subscription is open on `d`, not in trial, and has an active plan row with
`list_cents = price_cents * seats > 0`:

1. Build every candidate subset made of **all** eligible `stackable = 1` discounts plus **at most
   one** eligible `stackable = 0` discount (always including the subset with none of the
   `stackable = 0` discounts).
2. Score a subset in the active plan's currency:
   - Sum `value` across the subset's `percent` discounts (in basis points, where `10000` is 100%),
     capped at `10000`. Subtract `list_cents * pct_bps / 10000` rounded half up (for example, on
     `1000` cents, `125` bps subtracts `13` cents, leaving `987`) to get `after_pct`.
   - Sum `value` across the subset's `fixed` discounts. Fixed discounts are per subscription (not
     per seat) and given as a monthly amount in the active plan's currency; for a `year` plan,
     multiply that sum by 12. Subtract from `after_pct`, floored at `0`.
3. Pick the **winning** subset by lowest resulting `net_list_cents`. On a tie, prefer the subset
   with no `stackable = 0` discount; if two subsets with a `stackable = 0` discount still tie, pick
   the one whose `stackable = 0` discount has the earliest `local_day(ends_at)` (`NULL` counts as
   latest), then the lowest `subscription_discounts.id`.
4. Determine whether `d` is paused using this `net_list_cents` (section 5). If `d` is **not**
   paused (including when a discount reduced `net_list_cents` to `0`), consume 1 used day on every
   discount in the winning subset that has `max_used_days` set. If `d` is paused, no discount is
   consumed on `d`.

When no discounts are eligible, `net_list_cents` is simply `price_cents * seats`.

## 4. Amounts, rounding, currencies, and refunds

All amounts in the report are whole US cents (`USD`). Whenever a rule below says **round half up**,
a fraction of exactly `0.5` rounds upward to the next integer (never to the nearest even integer).
Do not drop fractional precision before the rounding step specified by each rule.

### Exchange rates

`fx_rates` holds how many US dollars one unit of a currency is worth, in millionths (`usd_micros`),
starting on `day`. `USD` is never converted and ignores any row for `USD` in `fx_rates`. All
currencies use cents.

- To convert an amount on a lookup day `L`, pick the newest row in `fx_rates` for that currency
  with `day <= L`, compute `amount_cents * usd_micros / 1_000_000`, and round half up.
- On a billable day `d`, a plan term `(plan row, k)` converts that day's `net_list_cents` into
  `effective_usd(d)` using `L =` the term's anchor day (`anniv(k)` for a `year` plan, or
  `local_day(effective_at)` for a `month` plan), even if the subscription was not yet started, was
  in trial, was paused, or had different discounts on `L`. Later changes in `fx_rates` do not alter
  an existing term until the next contract-year anniversary (for `year` plans).
- When a required exchange rate does not exist, raise `MissingRateError(currency, day)` where `day`
  is the exact lookup day `L` (`YYYY-MM-DD`).
- Only a plan term `(plan row, k)` that is actually in force on at least one billable day in the
  reported months needs an exchange rate (so a shadowed row, an earlier contract year that ended
  before `start_month`, a term paused or in trial for the whole range, or a term reduced to
  `net_list_cents = 0` for the whole range does not).
- Similarly, for a non-voided `subscription` invoice of a real customer, an exchange rate is needed
  only when an accepted refund event (`accepted > 0`, see below) falls in the reported months, or
  the reversal of a refund with `accepted > 0` falls in the reported months (even if both occur in
  the same month).

### Recurring revenue (`recurring_cents`)

`recurring_cents` is earned from billable days, not from invoice amounts. For each subscription,
split every calendar month `m` (with `D` real calendar days: 28, 29 in a leap year, 30, or 31) at
every local day where the subscription's active region (section 2, after region transfers and
merges) actually changes from the previous day (a transfer or merge to the same region does not
split it; do not merge non-adjacent pieces separated by a move to another region, even if the
middle piece has 0 billable days).

Within each resulting `(month, region)` piece of a plan term `(plan row, k)`, sum the exact
unrounded daily shares over its billable days: `effective_usd(d) / D` for a `month` plan, or
`effective_usd(d) / (12 * D)` for a `year` plan. Discount changes inside the same `(month, region)`
piece do not split the piece; their exact shares are added together before rounding.

Each plan term `(plan row, k)` keeps its own running total starting at `0` from its very first
billable month onward: after each piece in chronological order, add the piece's exact share to the
term's running total, round that running total half up to whole cents, subtract the previous
rounded running total, and add the difference to `recurring_cents` for `(month, region)`. When a
`year` plan's anniversary falls inside month `m`, terms `k - 1` and `k` each round on their own
running total and both add to `(m, region)`. A piece with 0 billable days contributes 0, and a
shorter report window produces the exact same cents for each month and region as a longer window.

### Ending run rate (`ending_mrr_cents`)

Let `E(m)` be the last calendar day of month `m`. For each subscription that is billable on local
day `E(m)`, its monthly run rate is `effective_usd(E(m))` for a `month` plan, or
`effective_usd(E(m)) / 12` rounded half up for a `year` plan. Each billable subscription's run rate
is rounded to whole cents before summing into `ending_mrr_cents` for the subscription's active
region on `E(m)`.

### Refunds (`refund_cents`) and net (`net_cents`)

- Only invoices with `kind = 'subscription'` belong in this report; `setup` invoices and their
  refunds (and reversals) are ignored.
- An invoice with `voided_at` set is ignored together with all refunds and reversals pointing to
  it, regardless of when it was voided.
- Accepted refunds on an invoice (in the invoice's own currency, before conversion) can never
  exceed `invoices.amount_cents`. For each invoice, start with `remaining = invoices.amount_cents`
  and process all of its refund events (at `refunded_at`) and reversal events (at `reversed_at`,
  when set) across all history in ascending UTC timestamp order. When a reversal and another
  refund's `refunded_at` share the exact same timestamp, process the reversal first; break ties of
  the same event kind by lowest `refunds.id`.
- On a refund event, its accepted amount is `min(amount_cents, remaining)` and is fixed from then
  on; decrease `remaining` by `accepted`. If `accepted > 0` and `local_day(refunded_at)` is in the
  reported months, convert `accepted` on its own using `L = local_day(issued_at)` (not the day of
  the refund), rounded half up to whole US cents, and add it to `refund_cents` for the month of
  `local_day(refunded_at)` and the subscription's active region on `local_day(issued_at)`.
- On a reversal event, increase `remaining` by that refund's `accepted` amount (not its raw
  `amount_cents`); this frees room only for refund events processed later, never retroactively. If
  `accepted > 0` and `local_day(reversed_at)` is in the reported months, subtract the exact same
  converted US cent amount (using `L = local_day(issued_at)`) from `refund_cents` for the month of
  `local_day(reversed_at)` and the subscription's active region on `local_day(issued_at)`.
- Because reversals subtract from `refund_cents`, `refund_cents` can be negative.
- `net_cents` is `recurring_cents - refund_cents`. It can be negative.
- Refunds and reversals affect only `refund_cents` and `net_cents`. They do not change
  `recurring_cents`, `ending_mrr_cents`, or any customer count.

## 5. Pauses

A pause row covers local days `d` with `local_day(paused_at) <= d`, and either `resumed_at` is
`NULL` or `d < local_day(resumed_at)`. A pause started and resumed on the same local day covers 0
days. Overlapping or adjacent pause rows never subtract a day twice.

Walk each subscription's local days `d` in chronological order within each local calendar year
(including months before `start_month`). A day is **pause-eligible** when the subscription is open
on `d`, not in trial, and has an active plan row with `net_list_cents > 0` (before conversion). On
a pause-eligible day `d`:

- If `d` is covered by at least one pause row with `kind = 'billing'`, then `d` is **paused
  (`billing`)**. Billing pauses never consume `subscriptions.pause_days_per_year` (even when a
  `customer` pause row also covers `d`, and even when `pause_days_per_year` is `0` or exhausted).
- Otherwise, if `d` is covered by at least one pause row with `kind = 'customer'`: when
  `subscriptions.pause_days_per_year` is `NULL`, `d` is **paused (`customer`)**; when it is set
  (including `0`), `d` is **paused (`customer`)** only if fewer than `pause_days_per_year`
  `customer`-paused days have been used so far in `d.year` (consuming 1 day of that allowance,
  which resets to 0 on January 1 and is not reset by moving regions, merging customers, switching
  plans, or reaching a contract-year anniversary). Once the allowance for that calendar year is
  used up, remaining `customer`-pause days in that year are **billable** instead of paused.

Pauses stop billing, but they do not extend `trial_ends_at`. While paused on `E(m)`, a subscription
adds 0 to `ending_mrr_cents` and does not count its owner in `active_customers`.

## 6. Customer counts

Customer counts are tracked per **effective owner** (across all subscriptions owned by that
customer on `E(m)`, across any region transfers, and across merges). Track a state of
`(ever_active, in_good_standing, paused_streak)` for each currently live (not yet merged away) real
customer, starting at `(false, false, 0)` before any activity or merge.

Walk calendar months `m` in chronological order through `end_month`, with `E(m)` the last calendar
day of month `m`:

1. **Apply merges due on or before `E(m)`**: for every live customer `root` that absorbs one or
   more previously live customers `s` with `owner(s, E(m)) = root`, let `G` be `{root}` plus those
   newly absorbed customers (with their states from the end of month `m - 1`). Set `root`'s carried
   state to `ever_active = any(x.ever_active)`, `in_good_standing = any(x.in_good_standing)`, and
   `paused_streak = min(x.paused_streak for x in G if x.in_good_standing)` (or `0` if none are in
   good standing). Remove the absorbed customers `s` from the live set; they do not count in
   `churned_customers`.
2. **Determine each live customer's raw state on `E(m)`** across all subscriptions with
   `owner(orig_c, E(m)) = root`:
   - `active`: at least one such subscription is billable on `E(m)`.
   - `paused`: not `active`, and at least one such subscription is paused on `E(m)`. The churn
     threshold is **3** if at least one of those paused subscriptions is paused (`customer`), or
     **2** if all of them are paused (`billing`).
   - `inactive`: neither `active` nor `paused` on `E(m)`.
3. **Update state and record counts** (when `m` is in `start_month..end_month`, credit every count
   to `root`'s own active region on `E(m)`; moving regions never counts as churn, new, or returning
   on its own):
   - `active`: reset `paused_streak` to 0 and count in `active_customers`. If `ever_active` is
     false, count in `new_customers` and set `ever_active` true; otherwise, if not in good
     standing, count in `returning_customers`. Set `in_good_standing` true.
   - `paused`: if in good standing, increase `paused_streak` by 1; once `paused_streak` reaches the
     churn threshold for this month-end (`3` or `2`, even across separate pauses, region transfers,
     or merges), count in `churned_customers` and set `in_good_standing` false. If already not in
     good standing, do not count in `churned_customers`.
   - `inactive`: reset `paused_streak` to 0. If in good standing, count in `churned_customers` and
     set `in_good_standing` false.
