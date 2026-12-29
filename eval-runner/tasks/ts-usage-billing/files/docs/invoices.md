# How an invoice is made

Every contract gets one invoice for each calendar month. Amounts are whole cents, without tax unless we
say so. Days and months are UTC, whatever offset a time is written with.

## 1. Rounding and splitting

- An amount is worked out exactly and rounded once, at the end. Exactly half a cent is rounded up.
- We often split an amount by weight, for example the charge of a meter over the seats. Each part is
  first cut down to whole cents. The cents left over go out one at a time to the parts that lost the
  largest fraction. When two parts lost exactly the same fraction, the one listed first goes first.
- The parts always add up to the amount. This has to be exact for our largest customers too. They use
  several billion units a month.

## 2. Usage records

- Records arrive in any order. The meter service sends a record again when it has to correct it. Records
  with the same `id` are one record, and the version we received last counts. A correction can change
  every other field, also the contract and the time.

## 3. Usage charges

- A meter can have `includedPerSeat`, which gives the contract a shared pool of free units for the month.
  The pool is `includedPerSeat` x the sum of active days of the contract's seats (section 4) / days in
  that month, rounded once (half up). For this meter, the pool is subtracted from the total units of all
  seats (down to 0), and only the remaining billable units go through the price tiers, starting at unit 1.
- A meter with `includedPerSeat` can also have `rolloverMonths`. Unused units from a month's pool stay
  available for the next `rolloverMonths` calendar months and then expire (with `1`, unused March units
  can be used in April and expire before May). In each month, a meter's total units consume the oldest
  available units first, before that month's own pool. To find the rolled-over units entering a month,
  replay the unbroken run of consecutive calendar months already closed for the contract directly before
  it, starting with no rolled-over units, using each closed month's own rounded pool and the total units
  on that meter's lines in its stored invoice (0 if the meter has no line). Rolled-over units are added
  to the month's own pool to form the month's free-unit pool.
- Prices are in cents for 1,000 units. A price tier begins after the tier before it and ends with unit
  number `upTo`. Each unit costs the price of the tier it falls into.
- All seats of a contract fill the tiers together. The charge of a meter is worked out for the billable
  units of all seats, rounded, and then split over the seats by their total units on that meter.
- A meter can have `priceChanges`, each giving new `tiers` from `from` (included) onward. Entries may be
  in any order; if two have the same `from`, the one listed last wins, and a change on or before the
  first day of the month replaces `tiers` for the start of the month. When pricing a meter with
  `priceChanges`, walk its usage in order of effective day from the first day of the month to the last.
  The meter's free-unit pool is used up first; once it is gone, each day's remaining billable units
  continue the cumulative billable unit count from where earlier days stopped, priced in the tiers active
  on that day. Exact thousandths of a cent are added across the whole month and rounded once at the end,
  then capped and split over the seats by their total units on that meter.
- A meter can have `capCents`, which limits its rounded charge (0 means no charge). A contract can also
  have `capCents`, which limits the sum of its usage charges, after each meter's cap and before top-ups,
  credits and tax. When the contract cap lowers that sum, the capped sum is split over the meters by
  their capped charges, and each meter's share is then split over its seats by their total units.
- The invoice has one line for each meter and seat with usage, even when the charge is 0. The lines
  follow the order of the meters on the contract, and within a meter the order of the seats.
- Usage is charged even when the seat was not active on that day, because scheduled reports keep running
  after somebody leaves.

## 4. Monthly minimum

- The minimum of a contract is the sum over its seats. A seat that was active all month adds
  `seatMinimumCents`. Any other seat adds `seatMinimumCents` x active days / days in that month. The days
  `from` and `to` are active days.
- A seat that left and came back is listed twice with the same `id`. It is still one seat, and no day
  counts twice.
- A meter with `countsTowardMinimum` set to `false` does not count toward the monthly minimum, neither
  for the contract nor for what each seat used. Other meters count with their usage charges from section
  3 (after any free units and caps).
- All seats share the minimum. Only the sum is rounded, not what each seat adds. When the usage charges
  of the meters that count are lower than the minimum, the difference is charged as a top-up.
- The top-up is split over the seats whose usage charges from those meters are lower than what they add
  to the minimum. The weight of a seat is the exact difference between the two. When there is a top-up,
  each of these seats gets one line with the item `minimum`, after the usage lines and in the order of
  the seats, even when its share is 0.

## 5. Credits

- Credits pay for usage charges, before tax. They belong to a customer, and all contracts of the customer
  share them. A credit `id` is unique only within a customer, so two customers may have a credit with the
  same `id`.
- The credit that runs out first is used first. Credits that never run out come last. Of two with the same
  last day, or two that never run out, the one listed first goes first.
- A credit pays only for usage from its `firstDay` (if set, included) up to and including its `lastDay`
  (if set). To find what a single day costs, take what section 3 gives when we leave out all usage after
  that day (keeping the month's free-unit pool and caps the same), and subtract what section 3 gives up
  to the day before. Each credit starts with the earliest day in its range that still has an unpaid
  amount, and what one credit has paid cannot be paid again by the next.
- A credit can have `monthlyCapCents`, which limits the total it can pay across all invoices of the
  customer for that invoice month, whether stored in an earlier run or created now (0 means it pays
  nothing). What cannot be used because of this limit stays in `remainingCents` for later months.
- The customer always pays at least the minimum of the contract. Because credits pay only usage charges
  and never a top-up, all credits on an invoice together are never more than the total usage charges plus
  any top-ups minus the minimum, no matter on which day the usage reached the minimum. What is not needed
  stays on the credits for later.
- The credits used are added up, and the sum is split once over the usage lines by their amounts.

## 6. Tax

- A meter can have its own tax rate, and 0 means tax-free. Meters without a rate use the rate of the
  contract, and so do top-ups.
- All lines with the same rate are taxed together, because Finance reports one amount for each rate. The
  tax is worked out on the sum of what is left after credits, and then split over these lines by what is
  left on each.

## 7. Previews and closing

- A preview is exactly the invoice that we would store if we closed the month now. It changes nothing.
  For a month that is already closed, it is the stored invoice.
- Closing a month goes through the contracts in their order. It stores the invoice of each contract and
  takes what the invoice used from the credits, so the next contract finds only what is left.
- A contract is billed once for a month. Closing the month again returns the stored invoices and takes
  nothing more from the credits.
- A contract cannot be billed when a record that belongs on the invoice names a seat or a meter that is
  not on the contract. It is reported in `failed` and uses no credits, and the other contracts are billed
  as usual. The month stays open for this contract, so that we can close it after a correction.
- Usage from an earlier month that is already closed for the contract goes on the next invoice we make
  for this contract; usage from a closed month after the one we are billing is never pulled back onto it.
  It counts on that invoice as usage of the first day of the invoice's month.
- A record on a stored invoice is settled. Versions of it that arrive later are ignored.
- Finance may mark a stored invoice `voided: true` and leave it in `books.invoices` for audit history (it
  restores any credits the invoice used to `remainingCents` when it does so). Leave voided invoices
  untouched in `books.invoices`, and treat them as absent when checking whether a month is closed,
  returning stored invoices, finding settled records or late usage, counting `monthlyCapCents`, or
  replaying `rolloverMonths`.
- Other services may change the invoices we return. That must never change the stored ones.
