def revenue_by_currency(orders):
    totals = {}
    for order in orders:
        totals[order["currency"]] = totals.get(order["currency"], 0) + order["total"]
    return totals


def coupon_usage(orders):
    """How often each coupon was used. Orders without one count as 'none'."""
    usage = {}
    for order in orders:
        code = order.get("coupon", "none")
        usage[code] = usage.get(code, 0) + 1
    return usage


def best_sellers(orders, limit=3):
    sold = {}
    for order in orders:
        for line in order["lines"]:
            sold[line["sku"]] = sold.get(line["sku"], 0) + line["quantity"]
    return sorted(sold, key=lambda sku: (-sold[sku], sku))[:limit]
