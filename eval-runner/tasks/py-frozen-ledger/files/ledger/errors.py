"""Exceptions raised by the ledger package."""


class LedgerError(Exception):
    """Base error for ledger operations."""


class FreezeError(LedgerError):
    """Raised when an audit freeze record is invalid or violated."""
