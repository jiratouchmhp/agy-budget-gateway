import json

from .model import Order, OrderLine


def to_json(order):
    # An order lists its keys in the order that is stored, the coupon last.
    entries = {**order, "lines": [dict(line) for line in order.lines]}
    return json.dumps(entries, separators=(",", ":"), ensure_ascii=False)


def from_json(text):
    data = json.loads(text)
    return Order(
        id=data["id"],
        customer=data["customer"],
        currency=data.get("currency", "EUR"),
        lines=tuple(OrderLine(line["sku"], line["quantity"], line["unit_price"]) for line in data["lines"]),
        subtotal=data["subtotal"],
        discount=data["discount"],
        shipping=data["shipping"],
        total=data["total"],
        coupon=data.get("coupon"),
        meta=data.get("meta", {}),
    )
