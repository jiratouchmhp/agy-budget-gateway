import os

DEFAULTS = {
    "sender": "no-reply@example.com",
    "transport": "dry_run",
    "currency": "EUR",
    "headers": {"X-Mailer": "mailer"},
}

_settings = None


def _load():
    global _settings
    if _settings is None:
        _settings = dict(DEFAULTS)
        _settings["sender"] = os.environ.get("MAIL_FROM", DEFAULTS["sender"])
    return _settings


def get_settings():
    """A copy of the settings."""
    return dict(_load())


def configure(**changes):
    """Changes the settings that are given. Headers are added to the ones already set."""
    unknown = set(changes) - set(DEFAULTS)
    if unknown:
        raise TypeError(f"unknown settings: {', '.join(sorted(unknown))}")
    settings = _load()
    settings["headers"].update(changes.pop("headers", {}))
    settings.update(changes)


def clear_settings():
    global _settings
    _settings = None
