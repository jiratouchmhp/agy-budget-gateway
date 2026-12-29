"""Which mailer the package-level functions act on."""

import contextlib
import contextvars

# The mailer that is running one of its handlers. Every thread has its own value.
_running = contextvars.ContextVar("running", default=None)
_default = None


def set_default(mailer):
    global _default
    _default = mailer


def default_mailer():
    return _default


def current_mailer():
    """The mailer that is running a handler in this thread, or else the default mailer."""
    return _running.get() or _default


@contextlib.contextmanager
def running_handlers(mailer):
    token = _running.set(mailer)
    try:
        yield
    finally:
        _running.reset(token)
