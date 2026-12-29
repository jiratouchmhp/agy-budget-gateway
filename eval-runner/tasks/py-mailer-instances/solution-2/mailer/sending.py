"""Sends mails and counts them."""

from . import core
from .core import Message, OptOuts

# The mails that were sent by the default mailer, oldest first.
outbox = core.default_mailer.outbox


def opt_out(address):
    """Sends nothing to this address from now on."""
    core.current_mailer().opt_out(address)


def send(to, template, data=None, headers=None):
    """Sends a mail and returns "sent", "opted_out" or "stopped".

    `headers` win over the headers in the settings. When the transport raises, the mail counts as
    failed, it is not in the outbox, and the caller gets the error.
    """
    return core.current_mailer().send(to, template, data, headers)


def stats():
    """How many mails were sent, opted out, stopped and failed. A copy."""
    return core.current_mailer().stats()


def reset_for_tests():
    """Starts again. Handlers stay, because plugins register them only once, when imported."""
    core.default_mailer._reset_for_tests()
