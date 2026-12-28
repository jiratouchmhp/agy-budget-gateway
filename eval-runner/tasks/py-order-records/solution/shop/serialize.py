import json

from .model import Order, OrderLine


def to_json(order):
    data = dict(order)
    data["lines"] = [dict(line) for line in order.lines]
    return json.dumps(data, separators=(",", ":"), ensure_ascii=False)


def from_json(text):
    data = json.loads(text)
    data.setdefault("currency", "EUR")
    data["lines"] = tuple(OrderLine(**line) for line in data["lines"])
    return Order(**data)
