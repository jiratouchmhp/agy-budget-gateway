import copy
import os

from .current import current_mailer

DEFAULTS = {
    "sender": "no-reply@example.com",
    "transport": "dry_run",
    "currency": "EUR",
    "headers": {"X-Mailer": "mailer"},
}
UNSET = object()


class Settings:
    """The settings (or overrides, for a child mailer) of one mailer."""

    def __init__(self, sender=UNSET, values=None, headers=None, *, empty=False):
        self._sender = os.environ.get("MAIL_FROM", DEFAULTS["sender"]) if (sender is UNSET and not empty) else sender
        if empty:
            self._values = {}
            self._headers = {}
        else:
            if values is None:
                self._values = {k: copy.deepcopy(v) for k, v in DEFAULTS.items() if k not in ("sender", "headers")}
            else:
                self._values = copy.deepcopy(values)
            self._headers = copy.deepcopy(DEFAULTS["headers"] if headers is None else headers)

    @classmethod
    def empty(cls):
        return cls(empty=True)

    def change(self, **changes):
        unknown = set(changes) - set(DEFAULTS)
        if unknown:
            raise TypeError(f"unknown settings: {', '.join(sorted(unknown))}")
        if "headers" in changes:
            for name, value in changes.pop("headers").items():
                # Store None as a tombstone so child mailers hide ancestor headers of the same name.
                self._headers[name] = None if value is None else copy.deepcopy(value)
        if "sender" in changes:
            self._sender = changes.pop("sender")
        self._values.update(copy.deepcopy(changes))


def resolve_chain_sender(chain, *, resolve):
    """Returns the effective sender along `chain` (root to leaf), resolving MAIL_FROM on root only."""
    for node in reversed(chain):
        if node._settings._sender is not UNSET:
            return node._settings._sender
    root = chain[0]
    if resolve:
        root._settings._sender = os.environ.get("MAIL_FROM", DEFAULTS["sender"])
        return root._settings._sender
    return UNSET


def lookup_chain_setting(chain, key):
    for node in reversed(chain):
        if key in node._settings._values:
            return copy.deepcopy(node._settings._values[key])
    return copy.deepcopy(DEFAULTS[key])


def merge_chain_headers(chain, extra=None):
    result = {}
    for node in chain:
        for name, value in node._settings._headers.items():
            if value is None:
                result.pop(name, None)
            else:
                result[name] = copy.deepcopy(value)
    if extra:
        for name, value in extra.items():
            if value is None:
                result.pop(name, None)
            else:
                result[name] = copy.deepcopy(value)
    return result


def get_settings():
    """A copy of the settings."""
    return current_mailer().get_settings()


def configure(**changes):
    """Changes the settings that are given. Headers are added to the ones already set."""
    current_mailer().configure(**changes)
