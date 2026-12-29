"""Which mailer the package-level functions act on."""

import contextlib

# The mailer that is running one of its handlers.
_running = None
_default = None


def set_default(mailer):
    global _default
    _default = mailer


def default_mailer():
    return _default


def current_mailer():
    """The mailer that is running a handler, or else the default mailer."""
    return _running or _default


@contextlib.contextmanager
def running_handlers(mailer):
    global _running
    before, _running = _running, mailer
    try:
        yield
    finally:
        _running = before
