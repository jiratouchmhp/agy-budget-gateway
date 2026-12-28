"""The parser as it was handed out, and a second correct one."""

MODELS = r'''from dataclasses import dataclass, field
from datetime import date
from typing import List


class StatementError(ValueError):
    def __init__(self, line: int, message: str) -> None:
        super().__init__(f"line {line}: {message}")
        self.line = line


@dataclass(frozen=True)
class Entry:
    date: date
    ref: str
    text: str
    amount_cents: int


@dataclass
class Statement:
    opening_cents: int
    closing_cents: int
    entries: List[Entry] = field(default_factory=list)
'''

ORIGINAL = r'''import re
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
'''

OTHER_CORRECT = r'''from datetime import date

from .models import Entry, Statement, StatementError


def _digits(text):
    return text != "" and all(c in "0123456789" for c in text)


def parse_amount(text):
    body = text.strip()
    if body == "":
        return None
    signs = 0
    negative = False
    upper = body.upper()
    if upper.endswith("DR") or upper.endswith("CR"):
        signs += 1
        negative = upper.endswith("DR")
        body = body[:-2].strip()
    if body[:1] == "(" and body[-1:] == ")":
        signs, negative, body = signs + 1, True, body[1:-1]
    if body[:1] == "-":
        signs, negative, body = signs + 1, True, body[1:]
    if body[-1:] == "-":
        signs, negative, body = signs + 1, True, body[:-1]
    if signs > 1:
        raise ValueError("more than one sign")
    whole, point, cents = body.partition(".")
    if point and not (_digits(cents) and len(cents) == 2):
        raise ValueError("bad cents")
    groups = whole.split(",")
    if not all(_digits(group) for group in groups):
        raise ValueError("bad digits")
    if len(groups) > 1 and (len(groups[0]) > 3 or any(len(g) != 3 for g in groups[1:])):
        raise ValueError("bad groups")
    value = int("".join(groups) + (cents or "00"))
    return -value if negative else value


def parse_date(text):
    parts = text.strip().split("/")
    if len(parts) != 3 or not all(_digits(p) for p in parts):
        raise ValueError("bad date")
    if len(parts[0]) != 2 or len(parts[1]) != 2 or len(parts[2]) not in (2, 4):
        raise ValueError("bad date")
    year = int(parts[2])
    if len(parts[2]) == 2:
        year = 1900 + year if year >= 69 else 2000 + year
    return date(year, int(parts[1]), int(parts[0]))


def parse_statement(text):
    lines = [(i + 1, line) for i, line in enumerate(text.split("\n")) if line.strip()]
    records = [(n, [f.strip() for f in line.split(";")]) for n, line in lines if line[0] != "#"]
    end = lines[-1][0] if lines else 0

    def value(number, field):
        try:
            cents = parse_amount(field)
        except ValueError:
            raise StatementError(number, "amount")
        if cents is None:
            raise StatementError(number, "no amount")
        return cents

    if not records:
        raise StatementError(end, "empty")
    number, first = records[0]
    if first[0] != "opening" or len(first) != 2:
        raise StatementError(number, "opening")
    opening = value(number, first[1])
    if len(records) < 2:
        raise StatementError(end, "short")
    if records[1][1] != ["date", "ref", "text", "amount"]:
        raise StatementError(records[1][0], "header")
    found = {}
    balance = opening
    for index, (number, fields) in enumerate(records[2:], start=2):
        if fields[0] == "closing":
            if len(fields) != 2 or value(number, fields[1]) != balance:
                raise StatementError(number, "closing")
            if index + 1 < len(records):
                raise StatementError(records[index + 1][0], "too much")
            return Statement(opening, balance, list(found.values()))
        if len(fields) != 4 or fields[1] == "":
            raise StatementError(number, "fields")
        try:
            day = parse_date(fields[0])
        except ValueError:
            raise StatementError(number, "date")
        cents = value(number, fields[3])
        if fields[1] not in found:
            found[fields[1]] = Entry(day, fields[1], fields[2], cents)
            balance += cents
    raise StatementError(end, "no closing")
'''
