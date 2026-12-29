import copy
from dataclasses import dataclass, field
from typing import Any, Iterator, Mapping, Optional, Tuple


class _ReadLikeDict(Mapping):
    """Lets plugins read a record like the dict it used to be."""

    _KEYS: Tuple[str, ...] = ()

    def _keys(self) -> Tuple[str, ...]:
        return self._KEYS

    def __getitem__(self, key: str) -> Any:
        if key not in self._keys():
            raise KeyError(key)
        value = getattr(self, key)
        return list(value) if isinstance(value, tuple) else copy.deepcopy(value)

    def __iter__(self) -> Iterator[str]:
        return iter(self._keys())

    def __len__(self) -> int:
        return len(self._keys())


@dataclass(frozen=True)
class OrderLine:
    sku: str
    quantity: int
    unit_price: int

    def __getitem__(self, key: str) -> Any:
        return getattr(self, key)

    def get(self, key: str, default: Any = None) -> Any:
        return getattr(self, key, default)

    def keys(self) -> Tuple[str, ...]:
        return ("sku", "quantity", "unit_price")


@dataclass(frozen=True)
class Order(_ReadLikeDict):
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

    _KEYS = ("id", "customer", "currency", "lines", "subtotal", "discount", "shipping", "total", "meta")

    def __post_init__(self) -> None:
        object.__setattr__(self, "meta", copy.deepcopy(self.meta))

    def _keys(self) -> Tuple[str, ...]:
        return self._KEYS if self.coupon is None else (*self._KEYS, "coupon")
