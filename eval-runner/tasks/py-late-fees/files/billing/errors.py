class BillingError(Exception):
    """Base error raised for billing and invoicing failures."""


class NotFoundError(BillingError):
    """Raised when a customer or invoice does not exist."""
