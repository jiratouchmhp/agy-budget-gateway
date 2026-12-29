from dataclasses import replace

_plugins = []


def register(plugin):
    _plugins.append(plugin)
    return plugin


def clear():
    _plugins.clear()


def run_plugins(order):
    """Each plugin gets the order with the data of the plugins before it."""
    for plugin in _plugins:
        extra = plugin(order)
        if extra:
            order = replace(order, meta={**order.meta, **extra})
    return order
