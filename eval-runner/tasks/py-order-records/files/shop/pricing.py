COUPONS = {"TEN": 10, "HALF": 50}
FREE_SHIPPING_FROM = 5000
SHIPPING = 490


def _update_total(order):
    order["total"] = order["subtotal"] - order["discount"] + order["shipping"]


def apply_coupon(order, code):
    """A new coupon replaces the old one. An unknown code changes nothing."""
    percent = COUPONS.get(code)
    if percent is None:
        return order
    order["coupon"] = code
    order["discount"] = order["subtotal"] * percent // 100
    _update_total(order)
    return order


def add_shipping(order):
    """Free when the goods, after discount, cost enough."""
    goods = order["subtotal"] - order["discount"]
    order["shipping"] = 0 if goods >= FREE_SHIPPING_FROM else SHIPPING
    _update_total(order)
    return order
