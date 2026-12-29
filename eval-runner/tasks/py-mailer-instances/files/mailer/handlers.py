"""Functions that plugins and services register."""

_hooks = []
_transports = {}
_filters = {}


def before_send(function=None, *, order=0):
    """Registers a function that gets each mail before it goes out.

    Use it as `@before_send` or as `@before_send(order=5)`. Low numbers run first, equal numbers in
    the order they were registered. A function that returns False stops the mail.
    """

    def register(function):
        function.order = order
        _hooks.append(function)
        return function

    return register if function is None else register(function)


def transport(name):
    """Registers the function that delivers mails when the setting `transport` is this name."""

    def register(function):
        _transports[name] = function
        return function

    return register


def template_filter(name):
    """Registers a function for templates. `{total|money}` uses the filter `money`."""

    def register(function):
        _filters[name] = function
        return function

    return register


def get_hooks():
    return sorted(_hooks, key=lambda function: function.order)


def get_transport(name):
    if name not in _transports:
        raise LookupError(f"unknown transport: {name}")
    return _transports[name]


def get_filter(name):
    if name not in _filters:
        raise LookupError(f"unknown filter: {name}")
    return _filters[name]
