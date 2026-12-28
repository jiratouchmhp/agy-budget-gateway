def packing(order):
    """Packs the heaviest lines first."""
    lines = order["lines"]
    lines.sort(key=lambda line: -line["quantity"])
    largest = lines.pop(0)
    return {"pack_first": largest["sku"], "others": len(lines)}
