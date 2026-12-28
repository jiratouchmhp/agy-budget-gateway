def loyalty(order):
    """One point per whole unit of money, double without a coupon."""
    points = order["total"] // 100
    if "coupon" not in order:
        points *= 2
    return {"points": points}
