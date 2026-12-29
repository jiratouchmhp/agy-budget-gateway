from dataclasses import dataclass, field
from datetime import date
from decimal import Decimal
from typing import Optional

PRIVATE = "private"
BUSINESS = "business"

DRAFT = "draft"
OPEN = "open"
PAID = "paid"
VOID = "void"
DISPUTED = "disputed"

CHARGE = "charge"
LATE_FEE = "late_fee"

APPROVED = "approved"
PENDING_FINANCE = "pending_finance"


@dataclass
class Customer:
    id: str
    name: str
    kind: str
    email: str


@dataclass
class LineItem:
    description: str
    amount_cents: int
    kind: str = CHARGE


@dataclass
class Payment:
    amount_cents: int
    paid_on: date
    reference: str = ""


@dataclass
class Invoice:
    id: str
    customer_id: str
    issued_on: date
    due_date: date
    items: list[LineItem] = field(default_factory=list)
    payments: list[Payment] = field(default_factory=list)
    status: str = OPEN
    reminders_sent: list[date] = field(default_factory=list)


@dataclass(frozen=True)
class AccountFeeRule:
    status: str
    approved_by: Optional[str] = None
    approved_on: Optional[str] = None
    grace_days: Optional[int] = None
    monthly_rate_percent: Optional[Decimal] = None
    flat_fee_cents: Optional[int] = None
    cap_cents: Optional[int] = None
    notes: str = ""


@dataclass(frozen=True)
class FeeSchedule:
    currency: str
    effective_from: date
    private: AccountFeeRule
    business: AccountFeeRule

    def for_kind(self, kind: str) -> AccountFeeRule:
        if kind == PRIVATE:
            return self.private
        if kind == BUSINESS:
            return self.business
        raise ValueError(f"unknown account kind: {kind!r}")


@dataclass(frozen=True)
class FeeAssessment:
    invoice_id: str
    customer_id: str
    amount_cents: int
    assessed_on: date


@dataclass(frozen=True)
class Reminder:
    invoice_id: str
    customer_id: str
    email: str
    balance_cents: int
    days_overdue: int
    sent_on: date


@dataclass(frozen=True)
class CycleSummary:
    run_date: date
    overdue_invoice_ids: list[str]
    reminders_sent: list[Reminder]
    fees_applied: list[FeeAssessment]
