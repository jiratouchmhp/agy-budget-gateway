from catalog.csvfile import read_rows
from catalog.money import parse_price
from catalog.store import find_variant, set_price, set_stock


def run_feed(db, text, clock):
    """Takes prices and stock from the file of the supplier. Returns the SKUs we do not sell."""
    unknown = []
    for row in read_rows(text):
        variant = find_variant(db, row["sku"])
        if variant is None:
            unknown.append(row["sku"])
            continue
        set_price(db, variant["id"], parse_price(row["price"]), clock())
        # The supplier leaves the last cell out when the stock did not change.
        if row["stock"] is not None:
            set_stock(db, variant["id"], int(row["stock"]), clock())
    db.commit()
    return unknown
