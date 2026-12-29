"""Ledger export entry points."""

from __future__ import annotations

import hashlib
import json
from collections.abc import Sequence
from datetime import date
from decimal import Decimal
from pathlib import Path

from .formatting import render_csv
from .freeze import REPO_ROOT, load_freeze_state
from .models import CurrencyTotal, ExportManifest, ExportRow, JournalEntry, LedgerExport
from .posting import post_entries

DEFAULT_SAMPLE_PATH = REPO_ROOT / "sample" / "march_2026.json"


def load_entries(path: str | Path | None = None) -> list[JournalEntry]:
    """Load journal entries from a JSON array file."""
    target = Path(path) if path is not None else DEFAULT_SAMPLE_PATH
    raw_items = json.loads(target.read_text(encoding="utf-8"))
    if not isinstance(raw_items, list):
        raise ValueError("entries JSON must be a list")
    entries: list[JournalEntry] = []
    for item in raw_items:
        entries.append(
            JournalEntry(
                entry_id=str(item["entry_id"]),
                posted_on=date.fromisoformat(str(item["posted_on"])),
                account=str(item["account"]),
                currency=str(item["currency"]),
                net_amount=Decimal(str(item["net_amount"])),
                tax_rate=Decimal(str(item["tax_rate"])),
                memo=None if item.get("memo") is None else str(item["memo"]),
            )
        )
    return entries


def summarize_rows(rows: Sequence[ExportRow]) -> tuple[CurrencyTotal, ...]:
    """Compute per-currency totals sorted by currency code."""
    buckets: dict[str, list[int]] = {}
    for row in rows:
        acc = buckets.setdefault(row.currency, [0, 0, 0, 0])
        acc[0] += 1
        acc[1] += row.net_cents
        acc[2] += row.tax_cents
        acc[3] += row.gross_cents
    return tuple(
        CurrencyTotal(
            currency=currency,
            entry_count=counts[0],
            net_cents=counts[1],
            tax_cents=counts[2],
            gross_cents=counts[3],
        )
        for currency, counts in sorted(buckets.items())
    )


def export_ledger(
    entries: Sequence[JournalEntry],
    *,
    period: str,
    as_of: date,
    freeze_path: str | Path | None = None,
) -> LedgerExport:
    """Post entries, sort rows, render CSV, and attach summary totals and manifest."""
    freeze = load_freeze_state(freeze_path)
    posted = post_entries(entries)
    rows = tuple(
        ExportRow(
            entry_id=item.entry_id,
            posted_on=item.posted_on,
            account=item.account,
            currency=item.currency,
            net_cents=item.net_cents,
            tax_cents=item.tax_cents,
            gross_cents=item.gross_cents,
            memo="" if item.memo is None else item.memo,
        )
        for item in sorted(posted, key=lambda p: (p.posted_on.isoformat(), p.entry_id))
    )
    totals = summarize_rows(rows)
    csv_text = render_csv(rows)
    digest = hashlib.sha256(csv_text.encode("utf-8")).hexdigest()
    manifest = ExportManifest(
        period=period,
        as_of=as_of,
        audit_id=freeze.audit_id if freeze.active else None,
        row_count=len(rows),
        sha256=digest,
    )
    return LedgerExport(rows=rows, totals=totals, csv_text=csv_text, manifest=manifest)
