"""Journal entry posting calculations.

Listed in config/audit_freeze.json; check docs/ledger-export.md before editing this file.
"""

from __future__ import annotations

from collections.abc import Sequence
from decimal import Decimal

from .models import JournalEntry, PostedEntry
from .rounding import round_cents


def post_entry(entry: JournalEntry) -> PostedEntry:
    """Convert a raw journal entry into rounded minor-unit posted amounts."""
    if isinstance(entry.net_amount, (bool, float)) or not isinstance(entry.net_amount, Decimal):
        raise ValueError("net_amount must be a Decimal")
    if isinstance(entry.tax_rate, (bool, float)) or not isinstance(entry.tax_rate, Decimal):
        raise ValueError("tax_rate must be a Decimal")
    if not entry.net_amount.is_finite() or not entry.tax_rate.is_finite():
        raise ValueError("net_amount and tax_rate must be finite")

    net_cents = round_cents(entry.net_amount, entry.currency)
    tax_cents = round_cents(entry.net_amount * entry.tax_rate, entry.currency)
    return PostedEntry(
        entry_id=entry.entry_id,
        posted_on=entry.posted_on,
        account=entry.account,
        currency=entry.currency,
        net_cents=net_cents,
        tax_cents=tax_cents,
        gross_cents=net_cents + tax_cents,
        memo=entry.memo,
    )


def post_entries(entries: Sequence[JournalEntry]) -> list[PostedEntry]:
    """Post every entry in order."""
    return [post_entry(entry) for entry in entries]
