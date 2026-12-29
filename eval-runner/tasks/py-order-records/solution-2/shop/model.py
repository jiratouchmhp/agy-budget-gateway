"""Orders as frozen records. Plugins can still read them like the dicts they used to be."""

from copy import deepcopy
from dataclasses import dataclass, field, fields


class ReadLikeDict:
    """The reading half of a dict, on top of the fields of a dataclass.

    Lists and dicts are handed out as copies, so nobody can change a record through them.
    """

    def _entries(self):
        return {f.name: getattr(self, f.name) for f in fields(self)}

    def __getitem__(self, key):
        value = self._entries()[key]
        return list(value) if isinstance(value, tuple) else deepcopy(value)

    def __contains__(self, key):
        return key in self._entries()

    def __iter__(self):
        return iter(self._entries())

    def __len__(self):
        return len(self._entries())

    def get(self, key, default=None):
        return self[key] if key in self else default

    def keys(self):
        return self._entries().keys()

    def values(self):
        return dict(self).values()

    def items(self):
        return dict(self).items()

    def _refuse(self, *args, **kwargs):
        raise TypeError(f"{type(self).__name__} is read-only")

    __setitem__ = __delitem__ = update = setdefault = pop = popitem = clear = _refuse


@dataclass(frozen=True)
class OrderLine(ReadLikeDict):
    sku: str
    quantity: int
    unit_price: int


@dataclass(frozen=True)
class Order(ReadLikeDict):
    id: str
    customer: str
    currency: str
    lines: tuple[OrderLine, ...]
    subtotal: int
    discount: int
    shipping: int
    total: int
    coupon: str | None = None
    meta: dict = field(default_factory=dict)

    def __post_init__(self):
        # Whoever passed the meta in still has it and may change it later.
        object.__setattr__(self, "meta", deepcopy(self.meta))

    def _entries(self):
        """The coupon comes last, and only when there is one. Stored orders look like this."""
        entries = super()._entries()
        coupon = entries.pop("coupon")
        return entries if coupon is None else {**entries, "coupon": coupon}
