from dataclasses import replace

_plugins = []


def register(plugin):
    _plugins.append(plugin)
    return plugin


def clear():
    _plugins.clear()


def _copy_for_plugin(order):
    """A plain dict, so that a plugin cannot change the order."""
    data = dict(order)
    data["lines"] = [dict(line) for line in order.lines]
    return data


def run_plugins(order):
    for plugin in _plugins:
        extra = plugin(_copy_for_plugin(order))
        if extra:
            order = replace(order, meta={**order.meta, **extra})
    return order
