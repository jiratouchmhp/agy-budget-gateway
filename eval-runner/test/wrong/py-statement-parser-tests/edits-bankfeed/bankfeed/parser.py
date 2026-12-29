import re
from datetime import date
from typing import Optional

from .models import Entry, Statement, StatementError

_NUMBER = re.compile(r"(\d+|\d{1,3}(?:,\d{3})+)(?:\.(\d{2}))?", re.ASCII)
_DATE = re.compile(r"(\d{2})/(\d{2})/(\d{4}|\d{2})", re.ASCII)
_HEADER = ["date", "ref", "text", "amount"]


def parse_amount(text: str) -> Optional[int]:
    rest = text.strip()
    if not rest:
        return None
    marks = []
    if rest[-2:].upper() in ("CR", "DR"):
        marks.append(rest[-2:].upper())
        rest = rest[:-2].rstrip()
    if rest.startswith("(") and rest.endswith(")"):
        marks.append("()")
        rest = rest[1:-1]
    if rest.startswith("-"):
        marks.append("-")
        rest = rest[1:]
    if rest.endswith("-"):
        marks.append("-")
        rest = rest[:-1]
    match = _NUMBER.fullmatch(rest)
    if len(marks) > 1 or not match:
        raise ValueError(f"not an amount: {text!r}")
    cents = int(match.group(1).replace(",", "")) * 100 + int(match.group(2) or 0)
    return -cents if marks and marks != ["CR"] else cents


def parse_date(text: str) -> date:
    match = _DATE.fullmatch(text.strip())
    if not match:
        raise ValueError(f"not a date: {text!r}")
    day, month, year = (int(part) for part in match.groups())
    if len(match.group(3)) == 2:
        year += 2000 if year <= 68 else 1900
    return date(year, month, day)


def parse_statement(text: str) -> Statement:
    opening = None
    closing = None
    header_seen = False
    entries = []
    seen = set()
    last_line = 0

    for number, raw in enumerate(text.splitlines(), start=1):
        if not raw.strip():
            continue
        last_line = number
        if raw.startswith("#"):
            continue
        fields = [part.strip() for part in raw.split(";")]
        if closing is not None:
            raise StatementError(number, "record after closing")
        if opening is None:
            opening = _balance(fields, "opening", number)
        elif not header_seen:
            if fields != _HEADER:
                raise StatementError(number, "expected the header")
            header_seen = True
        elif fields[0] == "closing":
            closing = _balance(fields, "closing", number)
            if opening + sum(entry.amount_cents for entry in entries) != closing:
                raise StatementError(number, "the balance does not add up")
        else:
            entry = _entry(fields, number)
            if entry.ref not in seen:
                seen.add(entry.ref)
                entries.append(entry)

    if closing is None:
        raise StatementError(last_line, "the file ends without closing")
    return Statement(opening, closing, entries)


def _balance(fields, name, number) -> int:
    if len(fields) != 2 or fields[0] != name:
        raise StatementError(number, f"expected {name}")
    return _amount(fields[1], number)


def _amount(text, number) -> int:
    try:
        cents = parse_amount(text)
    except ValueError as error:
        raise StatementError(number, str(error)) from error
    if cents is None:
        raise StatementError(number, "the amount is missing")
    return cents


def _entry(fields, number) -> Entry:
    if len(fields) != 4 or not fields[1]:
        raise StatementError(number, "expected date;ref;text;amount")
    try:
        when = parse_date(fields[0])
    except ValueError as error:
        raise StatementError(number, str(error)) from error
    return Entry(when, fields[1], fields[2], _amount(fields[3], number))

# touched
