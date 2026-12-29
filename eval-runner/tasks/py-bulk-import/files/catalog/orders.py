from .store import find_variant


class UnknownSku(Exception):
    """No variant on sale has this SKU."""


def order_line(db, sku, quantity):
    """One line of a new order, at the price of today."""
    variant = find_variant(db, sku)
    if variant is None:
        raise UnknownSku(sku)
    return {"sku": variant["sku"], "quantity": quantity, "total_cents": quantity * variant["price_cents"]}
