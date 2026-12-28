_plugins = []


def register(plugin):
    _plugins.append(plugin)
    return plugin


def clear():
    _plugins.clear()


def run_plugins(order):
    for plugin in _plugins:
        extra = plugin(order)
        if extra:
            order["meta"].update(extra)
    return order
