from dataclasses import replace

COUPONS = {"TEN": 10, "HALF": 50}
FREE_SHIPPING_FROM = 5000
SHIPPING = 490


def _reprice(order, **changes):
    changed = replace(order, **changes)
    return replace(changed, total=changed.subtotal - changed.discount + changed.shipping)


def apply_coupon(order, code):
    """A new coupon replaces the old one. An unknown code changes nothing."""
    percent = COUPONS.get(code)
    if percent is None:
        return order
    return _reprice(order, coupon=code, discount=order.subtotal * percent // 100)


def add_shipping(order):
    """Free when the goods, after discount, cost enough."""
    goods = order.subtotal - order.discount
    return _reprice(order, shipping=0 if goods >= FREE_SHIPPING_FROM else SHIPPING)
