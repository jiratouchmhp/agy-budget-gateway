"""Sends our mails. README.md has an example."""

from . import core
from .core import Mailer
from .handlers import before_send, template_filter, transport
from .sending import opt_out, outbox, reset_for_tests, send, stats
from .settings import configure, get_settings
from .templates import add_template, render

from . import builtin  # registers the built-in handlers

core.set_builtin_module(builtin)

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
