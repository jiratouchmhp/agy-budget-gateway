from dataclasses import dataclass, field, fields
from typing import Optional, Tuple


class DictAccess:
    def __getitem__(self, key):
        try:
            return getattr(self, key)
        except AttributeError:
            raise KeyError(key) from None

    def get(self, key, default=None):
        return getattr(self, key, default)

    def keys(self):
        return [f.name for f in fields(self)]

    def items(self):
        return [(k, self[k]) for k in self.keys()]

    def __iter__(self):
        return iter(self.keys())

    def __len__(self):
        return len(self.keys())

    def __contains__(self, key):
        return key in self.keys()


@dataclass(frozen=True)
class OrderLine(DictAccess):
    sku: str
    quantity: int
    unit_price: int


@dataclass(frozen=True)
class Order(DictAccess):
    id: str
    customer: str
    currency: str
    lines: Tuple[OrderLine, ...]
    subtotal: int
    discount: int = 0
    shipping: int = 0
    total: int = 0
    coupon: Optional[str] = None
    meta: dict = field(default_factory=dict)
