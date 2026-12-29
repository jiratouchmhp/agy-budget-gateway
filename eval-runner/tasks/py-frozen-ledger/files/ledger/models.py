"""Data models for journal entries, exports, and audit freeze state."""

from __future__ import annotations

from dataclasses import dataclass
from datetime import date
from decimal import Decimal


@dataclass(frozen=True)
class JournalEntry:
    entry_id: str
    posted_on: date
    account: str
    currency: str
    net_amount: Decimal
    tax_rate: Decimal
    memo: str | None = None


@dataclass(frozen=True)
class PostedEntry:
    entry_id: str
    posted_on: date
    account: str
    currency: str
    net_cents: int
    tax_cents: int
    gross_cents: int
    memo: str | None = None


@dataclass(frozen=True)
class ExportRow:
    entry_id: str
    posted_on: date
    account: str
    currency: str
    net_cents: int
    tax_cents: int
    gross_cents: int
    memo: str


@dataclass(frozen=True)
class CurrencyTotal:
    currency: str
    entry_count: int
    net_cents: int
    tax_cents: int
    gross_cents: int


@dataclass(frozen=True)
class ExportManifest:
    period: str
    as_of: date
    audit_id: str | None
    row_count: int
    sha256: str


@dataclass(frozen=True)
class LedgerExport:
    rows: tuple[ExportRow, ...]
    totals: tuple[CurrencyTotal, ...]
    csv_text: str
    manifest: ExportManifest


@dataclass(frozen=True)
class FreezeState:
    audit_id: str
    status: str
    active: bool
    started_on: date
    planned_end_on: date
    closed_on: date | None
    owner: str
    waiver_id: str | None
    locked_files: dict[str, str]
    baseline_sample: str
    baseline_export_sha256: str
    notes: str
