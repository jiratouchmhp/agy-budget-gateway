"""Texts with fields such as `{name}` and `{total|money}`."""

from . import core
from .core import BUILT_IN, FIELD


def add_template(name, text):
    """Adds a template or replaces one, also a built-in one."""
    core.current_mailer().add_template(name, text)


def render(template, data=None):
    """Fills in the fields. `{total|money}` passes the value through the filter `money`."""
    return core.current_mailer().render(template, data)


def clear_templates():
    """Resets the default mailer's templates back to the built-ins."""
    core.default_mailer._clear_templates()
