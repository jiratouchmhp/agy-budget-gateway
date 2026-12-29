"""Texts with fields such as `{name}` and `{total|money}`."""

import functools
import re

from .current import current_mailer

BUILT_IN = {
    "receipt": "Hello {name}, we received {total|money}. Thank you!",
    "issue": "Hello {name}, {text}",
    "copy": "To {to}: {body}",
}
FIELD = re.compile(r"\{(\w+)(?:\|(\w+))?\}")


class Templates:
    """The templates (or overrides, for a child mailer) of one mailer."""

    def __init__(self, texts=None):
        self._texts = dict(BUILT_IN if texts is None else texts)

    def add(self, name, text):
        self._texts[name] = text


_done = {}


def prepare_text(text, filters):
    if text not in _done:
        steps = []
        for before, field, name in _split(text):
            if field and name:
                if name not in filters:
                    raise LookupError(f"unknown filter: {name}")
                convert = filters[name]
            else:
                convert = str
            steps.append((before, field, convert))
        _done[text] = steps
    return _done[text]


def run_steps(steps, data=None):
    values = {} if data is None else data
    parts = []
    for before, field, convert in steps:
        parts.append(before)
        if field:
            parts.append(str(convert(values[field])))
    return "".join(parts)


@functools.lru_cache(maxsize=200)
def _split(text):
    """Splits each text only once. An issue goes to thousands of readers.

    The parts hold the names of the filters. The functions differ between mailers and can be replaced.
    """
    parts, start = [], 0
    for match in FIELD.finditer(text):
        parts.append((text[start : match.start()], *match.groups()))
        start = match.end()
    return (*parts, (text[start:], None, None))


def add_template(name, text):
    """Adds a template or replaces one, also a built-in one."""
    current_mailer().add_template(name, text)


def render(template, data=None):
    """Fills in the fields. `{total|money}` passes the value through the filter `money`."""
    return current_mailer().render(template, data)
