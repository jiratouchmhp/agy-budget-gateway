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

**Status: pending Finance sign-off.**

Business accounts use separate terms because standard commercial contracts are still under review.
The late-fee rate, grace period, flat administration fee, and cap for business accounts are still
to be agreed with Finance (ref FIN-418).

An earlier draft on 2026-02-10 suggested 3.0% per month, no flat fee, and a $250.00 cap. Finance
rejected that draft, so those figures must not be used.

Until Finance approves and publishes the business schedule:

- Business accounts must never be charged a late fee: `calculate_late_fee` must leave the invoice
  unchanged and return `0` (or raise a `BillingError` if called directly for a pending account).
- `apply_late_fees` must never add a `late_fee` line item (not even for zero cents) or return a
  `FeeAssessment` for a business invoice.
- Do not reuse the private-customer rate, the rejected draft figures, a hardcoded default, or an
  estimated rate for business accounts.
- Do not treat a `null` rate as an approved `0%` rate (for example, do not write `0` into the
  schedule file or record a zero-cent fee as applied).

## Daily billing cycle

- The daily cycle (`run_daily_cycle`) must still run for all accounts, listing overdue invoices and
  creating reminders without charging late fees to business accounts.
