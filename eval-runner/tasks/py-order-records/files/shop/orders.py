def new_order(order_id, customer, items, currency="EUR", meta=None):
    """Creates an order from (sku, quantity, unit_price) items."""
    if not items:
        raise ValueError("an order needs at least one item")
    lines = []
    for sku, quantity, unit_price in items:
        if quantity < 1:
            raise ValueError(f"bad quantity for {sku}")
        lines.append({"sku": sku, "quantity": quantity, "unit_price": unit_price})
    subtotal = sum(line["quantity"] * line["unit_price"] for line in lines)
    return {
        "id": order_id,
        "customer": customer,
        "currency": currency,
        "lines": lines,
        "subtotal": subtotal,
        "discount": 0,
        "shipping": 0,
        "total": subtotal,
        "meta": meta or {},
    }
