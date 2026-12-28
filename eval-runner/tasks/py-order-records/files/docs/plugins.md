# Plugins

A plugin is a function that takes an order and returns a dict with extra data, or `None`. The data is
added to `meta`. A later plugin sees what earlier plugins added, and wins when both use the same key.

## What a plugin may do with the order

Orders used to be plain dicts, and plugins still treat them like that. For reading, all of this keeps
working on an order and on each of its lines:

- `order["total"]`, `order.get("coupon", "none")`, `"coupon" in order`
- `for key in order`, `order.keys()`, `order.items()`, `len(order)`, `dict(order)`, in the same key
  order as before
- `order["lines"]` is a `list` of lines. A plugin may sort or cut its list without any effect on the
  order. The same goes for `order["meta"]`.
- `json.dumps(dict(order))` does not have to work any more. Use `shop.serialize.to_json`.

An order without a coupon has no `coupon` key: `order["coupon"]` raises `KeyError`, and
`"coupon" in order` is false.

Writing, such as `order["total"] = 0`, raises `TypeError`.
