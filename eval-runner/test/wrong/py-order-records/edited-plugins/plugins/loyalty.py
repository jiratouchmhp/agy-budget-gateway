def loyalty(order):
    """One point per whole unit of money, double without a coupon."""
    points = order.total // 100
    if order.coupon is None:
        points *= 2
    return {"points": points}
