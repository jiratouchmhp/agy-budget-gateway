from .pricing import add_shipping, apply_coupon
from .registry import run_plugins


def checkout(order, cache, coupon=None):
    """Prices the order, runs the plugins and stores the result."""
    if coupon:
        apply_coupon(order, coupon)
    add_shipping(order)
    run_plugins(order)
    cache.save(order)
    return order
