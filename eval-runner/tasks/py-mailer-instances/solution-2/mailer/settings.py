"""Settings for the active mailer."""

from . import core
from .core import DEFAULTS


def get_settings():
    """A copy of the settings."""
    return core.current_mailer().get_settings()


def configure(**changes):
    """Changes the settings that are given. Headers are added to the ones already set."""
    core.current_mailer().configure(**changes)


def clear_settings():
    """Resets the default mailer's settings back to defaults."""
    core.default_mailer._clear_settings()
