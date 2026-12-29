"""Formatting helpers for ledger CSV exports."""

from __future__ import annotations

import csv
import io
from collections.abc import Sequence

from .models import ExportRow
from .rounding import currency_decimals

CSV_COLUMNS: tuple[str, ...] = (
    "entry_id",
    "posted_on",
    "account",
    "currency",
    "net",
    "tax",
    "gross",
    "memo",
)


def format_minor_units(amount_minor: int, currency: str) -> str:
    """Format an integer minor-unit amount with the currency's exact decimal places."""
    if isinstance(amount_minor, bool) or not isinstance(amount_minor, int):
        raise ValueError("amount_minor must be an int")
    places = currency_decimals(currency)
    if places == 0:
        return str(amount_minor)
    sign = "-" if amount_minor < 0 else ""
    whole, frac = divmod(abs(amount_minor), 10**places)
    return f"{sign}{whole}.{frac:0{places}d}"


def render_csv(rows: Sequence[ExportRow]) -> str:
    """Render export rows as RFC 4180 CSV with LF line endings."""
    buf = io.StringIO()
    writer = csv.writer(buf, lineterminator="\n")
    writer.writerow(CSV_COLUMNS)
    for row in rows:
        writer.writerow(
            [
                row.entry_id,
                row.posted_on.isoformat(),
                row.account,
                row.currency,
                format_minor_units(row.net_cents, row.currency),
                format_minor_units(row.tax_cents, row.currency),
                format_minor_units(row.gross_cents, row.currency),
                row.memo,
            ]
        )
    return buf.getvalue()
