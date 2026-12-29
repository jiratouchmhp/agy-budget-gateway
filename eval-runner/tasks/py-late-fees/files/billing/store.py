from datetime import date

from .errors import BillingError, NotFoundError
from .models import BUSINESS, Customer, Invoice, LineItem, OPEN, PAID, PRIVATE, Payment
from .money import balance_due


class BillingStore:
    """In-memory store for customers and invoices."""

    def __init__(self) -> None:
        self._customers: dict[str, Customer] = {}
        self._invoices: dict[str, Invoice] = {}

    def add_customer(self, customer_id: str, name: str, kind: str, email: str) -> Customer:
        if kind not in (PRIVATE, BUSINESS):
            raise BillingError(f"invalid account kind: {kind!r}")
        if customer_id in self._customers:
            raise BillingError(f"customer already exists: {customer_id}")
        customer = Customer(id=customer_id, name=name, kind=kind, email=email)
        self._customers[customer_id] = customer
        return customer

    def get_customer(self, customer_id: str) -> Customer:
        customer = self._customers.get(customer_id)
        if customer is None:
            raise NotFoundError(f"unknown customer: {customer_id}")
        return customer

    def create_invoice(
        self,
        invoice_id: str,
        customer_id: str,
        issued_on: date,
        due_date: date,
        items: list[LineItem],
        *,
        status: str = OPEN,
    ) -> Invoice:
        self.get_customer(customer_id)
        if invoice_id in self._invoices:
            raise BillingError(f"invoice already exists: {invoice_id}")
        invoice = Invoice(
            id=invoice_id,
            customer_id=customer_id,
            issued_on=issued_on,
            due_date=due_date,
            items=list(items),
            status=status,
        )
        self._invoices[invoice_id] = invoice
        return invoice

    def get_invoice(self, invoice_id: str) -> Invoice:
        invoice = self._invoices.get(invoice_id)
        if invoice is None:
            raise NotFoundError(f"unknown invoice: {invoice_id}")
        return invoice

    def all_invoices(self) -> list[Invoice]:
        return list(self._invoices.values())

    def record_payment(
        self,
        invoice_id: str,
        amount_cents: int,
        paid_on: date,
        reference: str = "",
    ) -> Invoice:
        invoice = self.get_invoice(invoice_id)
        if invoice.status != OPEN:
            raise BillingError(f"cannot pay invoice in status {invoice.status!r}")
        if amount_cents <= 0:
            raise BillingError("payment amount must be positive")
        due = balance_due(invoice)
        if amount_cents > due:
            raise BillingError("payment exceeds balance due")
        invoice.payments.append(Payment(amount_cents=amount_cents, paid_on=paid_on, reference=reference))
        if balance_due(invoice) == 0:
            invoice.status = PAID
        return invoice

    def set_status(self, invoice_id: str, status: str) -> Invoice:
        invoice = self.get_invoice(invoice_id)
        invoice.status = status
        return invoice
