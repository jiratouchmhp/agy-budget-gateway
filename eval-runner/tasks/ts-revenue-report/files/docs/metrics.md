# Monthly revenue

`monthlyRevenue(db, from, to)` reports the months `from` to `to`, both included, written like
`2026-01`. It returns one row for each month and region, sorted by month and then region.

## Which rows

- A region is in the report when it has at least one account that is not a test account.
- Every such region has a row for every month, also when nothing happened. The numbers are then 0.
- Test accounts never count anywhere.

## Which month

- Times in the database are UTC. Each account has its own offset, `utc_offset_minutes`. The month and
  the day of a payment or refund are those on the account's local clock.
- An order counts in the month it was paid. An order without `paid_at` does not count.
- A refund counts in the month it was refunded, whenever the order was paid.

## Amounts

All amounts in the report are euro cents.

- `grossCents`: orders paid in the month. The value of an order is the sum of quantity times unit price
  over its items, before refunds.
- `refundCents`: refunds made in the month, as a positive number.
- `netCents`: gross minus refunds. It can be negative.

### Other currencies

`rates` holds how many euros one unit of a currency is worth, in millionths, from that day on. There is
no row for `EUR`, which needs no conversion. All currencies have cents.

- An order uses the newest rate that is not later than the local day of its payment. Rates are not
  published every day.
- A refund uses the same rate as its order, not the rate of the day of the refund.
- Each order and each refund is converted on its own and rounded to whole cents, with half a cent
  rounding up. The rounded amounts are then added up.
- When an order or refund that belongs in the report has no usable rate, the function throws
  `MissingRateError` with the ID of the order. Orders and refunds outside the reported months do not
  matter.

## Accounts

- `payingAccounts`: how many different accounts paid at least one order in the month. Refunds change
  nothing about this, and neither does an order without items.
- `newAccounts`: how many accounts paid their very first order in the month. Payments before `from`
  count when deciding what the first one is.
