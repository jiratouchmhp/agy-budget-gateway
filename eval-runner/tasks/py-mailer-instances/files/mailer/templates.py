"""Texts with fields such as `{name}` and `{total|money}`."""

import re

from .handlers import get_filter

BUILT_IN = {
    "receipt": "Hello {name}, we received {total|money}. Thank you!",
    "issue": "Hello {name}, {text}",
    "copy": "To {to}: {body}",
}
FIELD = re.compile(r"\{(\w+)(?:\|(\w+))?\}")

_templates = dict(BUILT_IN)


def add_template(name, text):
    """Adds a template or replaces one, also a built-in one."""
    _templates[name] = text


def render(template, data=None):
    """Fills in the fields. `{total|money}` passes the value through the filter `money`."""
    if template not in _templates:
        raise LookupError(f"unknown template: {template}")
    text = ""
    for part in _split(_templates[template]):
        if isinstance(part, str):
            text += part
        else:
            field, convert = part
            text += str(convert((data or {})[field]))
    return text


def _split(text, done={}):
    """Splits each text only once. An issue goes to thousands of readers."""
    if text not in done:
        parts, start = [], 0
        for match in FIELD.finditer(text):
            field, name = match.groups()
            parts.append(text[start : match.start()])
            parts.append((field, get_filter(name) if name else str))
            start = match.end()
        done[text] = [*parts, text[start:]]
    return done[text]


def clear_templates():
    _templates.clear()
    _templates.update(BUILT_IN)
