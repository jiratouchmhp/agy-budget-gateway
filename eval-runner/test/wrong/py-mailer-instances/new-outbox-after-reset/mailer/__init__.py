"""Sends our mails. README.md has an example."""

from .current import default_mailer
from .handlers import before_send, template_filter, transport
from .sending import Mailer, opt_out, reset_for_tests, send, stats
from .settings import configure, get_settings
from .templates import add_template, render

from . import builtin  # registers the built-in handlers


def __getattr__(name):
    if name == "outbox":
        return default_mailer().outbox
    raise AttributeError(name)


__all__ = [
    "Mailer",
    "add_template",
    "before_send",
    "configure",
    "get_settings",
    "opt_out",
    "outbox",
    "render",
    "reset_for_tests",
    "send",
    "stats",
    "template_filter",
    "transport",
]
