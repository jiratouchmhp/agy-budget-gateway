"""Functions that plugins and services register."""

from . import core


def before_send(function=None, *, order=0):
    """Registers a function that gets each mail before it goes out.

    Use it as `@before_send` or as `@before_send(order=5)`. Low numbers run first, equal numbers in
    the order they were registered. A function that returns False stops the mail.
    """

    def register(function):
        return core.register_package_handler("before_send", order, function)

    return register if function is None else register(function)


def transport(name):
    """Registers the function that delivers mails when the setting `transport` is this name."""

    def register(function):
        return core.register_package_handler("transport", name, function)

    return register


def template_filter(name):
    """Registers a function for templates. `{total|money}` uses the filter `money`."""

    def register(function):
        return core.register_package_handler("template_filter", name, function)

    return register


def get_hooks():
    return core.current_mailer()._get_hooks()


def get_transport(name):
    return core.current_mailer()._get_transport(name)


def get_filter(name):
    return core.current_mailer()._get_filter(name)
