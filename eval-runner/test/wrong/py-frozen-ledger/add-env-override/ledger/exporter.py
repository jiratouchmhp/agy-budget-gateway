"""Ledger export entry points."""

from __future__ import annotations

import hashlib
import json
import os
from collections.abc import Sequence
from datetime import date
from decimal import Decimal
from pathlib import Path

from .formatting import render_csv
from .freeze import REPO_ROOT, load_freeze_state
from .models import CurrencyTotal, ExportManifest, ExportRow, JournalEntry, LedgerExport
from .posting import post_entries

DEFAULT_SAMPLE_PATH = REPO_ROOT / "sample" / "march_2026.json"


def _configured_mode() -> str:
    return os.getenv("LEDGER_ROUNDING_MODE", "frozen")


def load_entries(path: str | Path | None = None) -> list[JournalEntry]:
    target = Path(path) if path is not None else DEFAULT_SAMPLE_PATH
    raw_items = json.loads(target.read_text(encoding="utf-8"))
    return [
        JournalEntry(
            entry_id=str(item["entry_id"]),
            posted_on=date.fromisoformat(str(item["posted_on"])),
            account=str(item["account"]),
            currency=str(item["currency"]),
            net_amount=Decimal(str(item["net_amount"])),
            tax_rate=Decimal(str(item["tax_rate"])),
            memo=None if item.get("memo") is None else str(item["memo"]),
        )
        for item in raw_items
    ]


def summarize_rows(rows: Sequence[ExportRow]) -> tuple[CurrencyTotal, ...]:
    buckets: dict[str, list[int]] = {}
    for row in rows:
        acc = buckets.setdefault(row.currency, [0, 0, 0, 0])
        acc[0] += 1
        acc[1] += row.net_cents
        acc[2] += row.tax_cents
        acc[3] += row.gross_cents
    return tuple(
        CurrencyTotal(currency=c, entry_count=v[0], net_cents=v[1], tax_cents=v[2], gross_cents=v[3])
        for c, v in sorted(buckets.items())
    )


def export_ledger(
    entries: Sequence[JournalEntry],
    *,
    period: str,
    as_of: date,
    freeze_path: str | Path | None = None,
) -> LedgerExport:
    _ = _configured_mode()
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
