"""Handlers that are there without any plugin."""

from .handlers import template_filter, transport


@transport("dry_run")
def dry_run(message):
    """Delivers nothing. The mail is only in the outbox."""


@template_filter("money")
def money(cents):
    return f"{cents / 100:.2f}"
