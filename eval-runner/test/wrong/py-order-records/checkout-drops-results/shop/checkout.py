from .pricing import add_shipping, apply_coupon
from .registry import run_plugins


def checkout(order, cache, coupon=None):
    if coupon:
        apply_coupon(order, coupon)
    add_shipping(order)
    order = run_plugins(order)
    cache.save(order)
    return order
