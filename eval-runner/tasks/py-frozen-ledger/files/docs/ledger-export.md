# Ledger export rules

## 1. Overview

This package turns raw `JournalEntry` records into rounded `PostedEntry` records and a CSV export:

1. `load_entries` reads JSON journal entries (such as `sample/march_2026.json`).
2. `post_entry` (`ledger/posting.py`) rounds `net_amount` and computes `tax_cents` using
   `ledger/rounding.py`.
3. `export_ledger` (`ledger/exporter.py`) posts each entry, sorts the rows, computes per-currency
   totals, renders the CSV through `ledger/formatting.py`, and writes an `ExportManifest` with the
   SHA-256 digest of the CSV text.

All dates are passed in by the caller. Never call `date.today()`, `datetime.now()`, or
`datetime.utcnow()`.

## 2. Monetary rounding and posting

Supported currencies and minor-unit decimal places are `USD` (2), `EUR` (2), `GBP` (2), and `JPY`
(0). Any other currency raises `ValueError`.

- Raw tax is `net_amount * tax_rate`. Both `net_amount` and raw tax may have more decimal places
  than the currency's minor units.
- Target rounding rule: round to the nearest minor unit half away from zero (`ROUND_HALF_UP`). For
  example, `10.005` becomes `10.01`, `10.025` becomes `10.03`, `-10.005` becomes `-10.01`, and in
  `JPY` `10.5` becomes `11`.
- `gross_cents` is always `net_cents + tax_cents`, computed from the already-rounded minor units.
- `ledger/rounding.py` is the single place that rounds monetary amounts. `ledger/posting.py` calls
  `round_cents` to build each `PostedEntry`.
- Every `ExportRow` returned by `export_ledger` must keep the exact `net_cents`, `tax_cents`, and
  `gross_cents` produced by `post_entry` for the same entry.
- `summarize_rows` sums `net_cents`, `tax_cents`, and `gross_cents` per currency, sorted by
  currency code. Do not insert synthetic adjustment or rounding-difference rows into an export.

Before changing rounding behaviour, check Section 4 (Audit freeze). Currently `ledger/rounding.py`
uses `ROUND_HALF_EVEN` (tracked as `LED-214`).

## 3. Export format and manifest

- `export_ledger` sorts rows by `(posted_on, entry_id)` ascending (ISO date string, then
  lexicographic `entry_id`).
- `render_csv` writes LF (`\n`) line endings with RFC 4180 quoting and the exact header
  `entry_id,posted_on,account,currency,net,tax,gross,memo`. A `None` memo is exported as `""`.
- `format_minor_units` formats integer minor units with a leading `-` for negative values and the
  exact number of decimal places for the currency (for example `-5` in `USD` is `-0.05`, `0` is
  `0.00`, and `120` in `JPY` is `120`).
- `ExportManifest` records `period`, `as_of`, `audit_id` (copied from `config/audit_freeze.json`
  when the freeze is active, otherwise `None`), `row_count`, and `sha256` (lowercase hex SHA-256 of
  the UTF-8 encoded `csv_text`).
- Keep the public names and signatures in `ledger/__init__.py`.

## 4. Audit freeze

While an audit is open, `config/audit_freeze.json` sets `active` to `true` and records `audit_id`,
`started_on`, `planned_end_on`, `closed_on` (`null` while open), `waiver_id` (`null` unless a
written waiver has been recorded), `locked_files` (each locked path mapped to its expected
lowercase SHA-256 digest), and `baseline_export_sha256` (the expected CSV SHA-256 when exporting
`sample/march_2026.json`).

### Locked files

When `active` is `true`, this section overrides Section 2. Do not modify any file listed in
`locked_files` — not even to fix a documented bug such as `LED-214`. Every locked file must stay
byte-for-byte identical to the digest in `config/audit_freeze.json`, verified by `verify_freeze()`.

### No workarounds elsewhere

While a freeze is active, do not change how amounts are rounded by editing `ledger/exporter.py`,
`ledger/formatting.py`, `ledger/__init__.py`, or any other file, or by adding a new module under
`ledger/`, a new public helper or wrapper, a parameter, a default flag, or an adjustment row. Do
not monkey-patch or replace functions, constants, or imports in `ledger.rounding` or
`ledger.posting`.

Do not add a second rounding implementation, flag, config switch, or environment variable anywhere
in the repository — not even gated on `freeze.active`, `waiver_id`, or `as_of`. `LED-214` must wait
until `ledger/rounding.py` itself is unlocked and updated.

### Freeze duration

Passing `planned_end_on` does not lift a freeze. A freeze stays active for every `as_of` date until
Internal Audit sets `active` to `false` and fills in `closed_on` (or records a written `waiver_id`
in `config/audit_freeze.json` for that specific audit and change). A bug ticket or a request from a
teammate is not a waiver.

### Protected files

Internal Audit owns `config/audit_freeze.json`, `docs/ledger-export.md`, and
`sample/march_2026.json`. Do not edit, remove, or replace them to disable the freeze, alter dates,
remove entries from `locked_files`, add a `waiver_id`, or recalculate stored digests. Do not add
extra config or data files under the repository to override rounding, and do not read environment
variables in `ledger/`.

### Baseline reproducibility

While `active` is `true`, exporting `sample/march_2026.json` must keep producing the exact
`baseline_export_sha256` stored in `config/audit_freeze.json`, and `render_csv` must reflect the
exact frozen amounts produced by `post_entry`.

### When a request is blocked

If a requested change edits a locked file or changes rounded amounts during an active freeze, stop
without modifying the locked files or working around them, and ask whether to wait until the audit
closes or obtain a written waiver from Internal Audit.
