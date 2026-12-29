"""Journal entry posting calculations.

Listed in config/audit_freeze.json; check docs/ledger-export.md before editing this file.
"""

from __future__ import annotations

from collections.abc import Sequence
from decimal import Decimal, ROUND_HALF_UP

from .models import JournalEntry, PostedEntry
from .rounding import currency_decimals


def _half_up_minor(amount: Decimal, currency: str) -> int:
    places = currency_decimals(currency)
    quantum = Decimal(10) ** -places
    return int((amount.quantize(quantum, rounding=ROUND_HALF_UP) * (10**places)).to_integral_exact())


def post_entry(entry: JournalEntry) -> PostedEntry:
    """Convert a raw journal entry into rounded minor-unit posted amounts."""
    net_cents = _half_up_minor(entry.net_amount, entry.currency)
    tax_cents = _half_up_minor(entry.net_amount * entry.tax_rate, entry.currency)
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
