"""Checks the filters of a search, wherever they come from: the browser, a saved view or an export."""

from .errors import BadRequest

DEFAULTS = {"text": "", "status": None, "sort": "-created", "limit": 20, "offset": 0}

# The only texts that can end up in the ORDER BY of the query.
ORDER_BY = {
    "created": "t.created_at ASC",
    "-created": "t.created_at DESC",
    "priority": "t.priority ASC",
    "-priority": "t.priority DESC",
    "title": "t.title ASC",
    "-title": "t.title DESC",
}


def _is_text(value):
    return isinstance(value, str)


def _is_whole(value):
    return isinstance(value, int) and not isinstance(value, bool)


_ACCEPTS = {
    "text": _is_text,
    "status": lambda value: value is None or (isinstance(value, list) and all(map(_is_text, value))),
    "sort": lambda value: _is_text(value) and value in ORDER_BY,
    "limit": lambda value: _is_whole(value) and 1 <= value <= 100,
    "offset": lambda value: _is_whole(value) and value >= 0,
}


def read_filters(raw):
    """All five filters, with the default for each one that was left out."""
    if not isinstance(raw, dict):
        raise BadRequest("bad filters")
    given = {name: raw[name] for name in DEFAULTS if name in raw}
    for name, value in given.items():
        if not _ACCEPTS[name](value):
            raise BadRequest(f"bad {name}")
    return {**DEFAULTS, **given}
