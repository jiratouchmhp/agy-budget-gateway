# Orders

`Order` fields, in this order:

| field | type | note |
| --- | --- | --- |
| `id` | `str` | |
| `customer` | `str` | |
| `currency` | `str` | `EUR` for orders stored before we sold abroad |
| `lines` | `tuple[OrderLine, ...]` | |
| `subtotal` | `int` | cents, sum of the lines |
| `discount` | `int` | cents |
| `shipping` | `int` | cents |
| `total` | `int` | cents, subtotal - discount + shipping |
| `coupon` | `str` or `None` | `None` when no coupon was used |
| `meta` | `dict` | free data, for example from plugins |

`OrderLine` fields: `sku` (`str`), `quantity` (`int`), `unit_price` (`int`, cents).

## Stored orders

Orders are stored as JSON text. Other systems compare that text byte by byte, so the order of the
keys and the spacing must not change. An order without a coupon has no `coupon` key at all.

Changing the `meta` that somebody passed in, or that they got from an order through a plugin, must
not change the order.
