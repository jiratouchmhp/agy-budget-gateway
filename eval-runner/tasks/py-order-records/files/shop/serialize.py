import json


def to_json(order):
    # The coupon goes last when there is one, because it is added later.
    return json.dumps(order, separators=(",", ":"), ensure_ascii=False)


def from_json(text):
    order = json.loads(text)
    order.setdefault("currency", "EUR")
    order.setdefault("meta", {})
    return order
