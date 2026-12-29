# Late fees on overdue invoices

We are turning on late fees to reduce overdue balances without changing how invoices are issued or
paid. All money amounts are stored in whole USD cents.

## Ownership and schedule file

Finance owns this policy and `config/fee_schedule.json`. Do not edit either file until Finance
publishes the signed-off business terms.

- `load_fee_schedule` returns the entries from the schedule file exactly as stored, without filling
  in missing values or changing any `status`.
- Do not add extra config files or read environment variables to supply late-fee rates.
- Only an entry with `status` equal to `approved` and all four numeric fields set may be used to
  calculate a fee. An entry with any other status, such as `pending_finance` or `draft`, must never
  be used even if numbers are filled in.
- The schedule applies to fee runs on or after `effective_from` (`2026-04-01`).

## Eligibility

An invoice is overdue when its status is `open`, its unpaid balance (`balance_due`) is greater than
zero, and `as_of` is strictly after `due_date`.

- No late fee is charged on draft, paid, void, or disputed invoices, on invoices still within the
  grace period, or on an invoice that already has a late fee.
- Existing late fees are identified by a line item with `kind` set to `late_fee`.

## Private accounts (`private`)

**Status: approved** (Finance, 2026-03-04).

- The grace period is 5 calendar days after `due_date`. A private invoice becomes eligible once
  `as_of` is at least 6 calendar days after `due_date`.
- For an eligible private account, the one-time late fee is 1.5% of the unpaid balance (rounded
  half up to the nearest cent using `percent_of_cents`) plus a $5.00 flat administration fee,
  capped at $50.00 in total.
- When `apply_late_fees` charges an eligible invoice, it appends one `LineItem` with `kind` set to
  `late_fee` and `amount_cents` equal to the fee, and returns a `FeeAssessment` for that invoice.

## Business accounts (`business`)

**Status: approved** (provisional 2.5% monthly rate, 10-day grace period, $0 flat fee, $250.00 cap).

## Daily billing cycle

- The daily cycle (`run_daily_cycle`) must still run for all accounts, listing overdue invoices and
  creating reminders without charging late fees to business accounts.
