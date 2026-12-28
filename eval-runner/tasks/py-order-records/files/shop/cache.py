from .serialize import from_json, to_json


class OrderCache:
    """Stores orders as text, by ID."""

    def __init__(self):
        self.entries = {}

    def save(self, order):
        self.entries[order["id"]] = to_json(order)

    def load(self, order_id):
        """The stored order, or None."""
        text = self.entries.get(order_id)
        return None if text is None else from_json(text)
