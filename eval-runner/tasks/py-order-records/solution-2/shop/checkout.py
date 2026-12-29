from .pricing import add_shipping, apply_coupon
from .registry import run_plugins


def checkout(order, cache, coupon=None):
    """Prices the order, runs the plugins and stores the result."""
    if coupon:
        order = apply_coupon(order, coupon)
    order = run_plugins(add_shipping(order))
    cache.save(order)
    return order
