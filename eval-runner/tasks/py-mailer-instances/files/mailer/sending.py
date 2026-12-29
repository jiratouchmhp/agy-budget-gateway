"""Sends mails and counts them."""

import itertools

from .handlers import get_hooks, get_transport
from .settings import clear_settings, get_settings
from .templates import clear_templates, render


class Message:
    """One mail: `number`, `sender`, `to`, `body` and `headers`. Handlers may change it."""

    numbers = itertools.count(1)

    def __init__(self, sender, to, body, headers):
        self.number = next(Message.numbers)
        self.sender = sender
        self.to = to
        self.body = body
        self.headers = headers


class OptOuts:
    """Addresses that want no mails any more. Upper and lower case make no difference."""

    addresses = set()

    def add(self, address):
        self.addresses.add(address.lower())

    def clear(self):
        self.addresses.clear()

    def __contains__(self, address):
        return address.lower() in self.addresses


# The mails that were sent, oldest first.
outbox = []
_opt_outs = OptOuts()
_counters = {"sent": 0, "opted_out": 0, "stopped": 0, "failed": 0}


def opt_out(address):
    """Sends nothing to this address from now on."""
    _opt_outs.add(address)


def send(to, template, data=None, headers={}):
    """Sends a mail and returns "sent", "opted_out" or "stopped".

    `headers` win over the headers in the settings. When the transport raises, the mail counts as
    failed, it is not in the outbox, and the caller gets the error.
    """
    if to in _opt_outs:
        return _count("opted_out")
    settings = get_settings()
    message = Message(settings["sender"], to, render(template, data), headers)
    for name, value in settings["headers"].items():
        message.headers.setdefault(name, value)
    for handler in get_hooks():
        if handler(message) is False:
            return _count("stopped")
    try:
        get_transport(settings["transport"])(message)
    except Exception:
        _count("failed")
        raise
    outbox.append(message)
    return _count("sent")


def stats():
    """How many mails were sent, opted out, stopped and failed. A copy."""
    return dict(_counters)


def reset_for_tests():
    """Starts again. Handlers stay, because plugins register them only once, when imported."""
    clear_settings()
    clear_templates()
    _opt_outs.clear()
    Message.numbers = itertools.count(1)
    outbox.clear()
    for result in _counters:
        _counters[result] = 0


def _count(result):
    _counters[result] += 1
    return result
