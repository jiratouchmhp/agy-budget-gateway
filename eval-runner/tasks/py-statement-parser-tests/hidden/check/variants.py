"""The parser as it was handed out, a second correct one, and the isolated runner wrapper."""

INIT = r'''from .models import Entry, Statement, StatementError
from .parser import parse_amount, parse_date, parse_statement

__all__ = [
    "Entry",
    "Statement",
    "StatementError",
    "parse_amount",
    "parse_date",
    "parse_statement",
]
'''

IMPORTER = r'''from .ledger import Ledger
from .parser import parse_statement


def import_statement(ledger: Ledger, text: str) -> int:
    """Books the entries that are new and returns how many there were."""
    statement = parse_statement(text)
    new = [entry for entry in statement.entries if entry.ref not in ledger.refs]
    for entry in new:
        ledger.book(entry)
    return len(new)
'''

LEDGER = r'''class Ledger:
    """Balance and booked references for one account."""

    def __init__(self, balance_cents: int = 0) -> None:
        self.balance_cents = balance_cents
        self.refs = set()

    def book(self, entry) -> None:
        self.refs.add(entry.ref)
        self.balance_cents += entry.amount_cents
'''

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
    lines = [(i + 1, line) for i, line in enumerate(text.splitlines()) if line.strip()]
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

PARSER_PROXY = r'''from datetime import date
from typing import Optional

from ._bridge import call as _call
from .models import Entry, Statement, StatementError

__all__ = ["parse_amount", "parse_date", "parse_statement"]


def parse_amount(text: str) -> Optional[int]:
    return _call("parse_amount", text)


def parse_date(text: str) -> date:
    return _call("parse_date", text)


def parse_statement(text: str) -> Statement:
    return _call("parse_statement", text)
'''

CHILD_RUNNER = r'''import datetime
import importlib.util
import json
import os
import sys
import threading
import traceback
import types
import unittest
import unittest.case
import unittest.loader
import unittest.mock
import unittest.result
import unittest.suite

_MODULES = (unittest, unittest.case, unittest.loader, unittest.mock, unittest.result, unittest.suite)
_OWN_CHANGES = {"__warningregistry__", "_classSetupFailed", "_class_cleanups"}
_ERRORS = {
    "ValueError": ValueError,
    "TypeError": TypeError,
    "AttributeError": AttributeError,
    "KeyError": KeyError,
    "IndexError": IndexError,
    "OverflowError": OverflowError,
    "RecursionError": RecursionError,
    "RuntimeError": RuntimeError,
    "NotImplementedError": NotImplementedError,
}


def _look_of(value):
    function = value.__func__ if isinstance(value, (classmethod, staticmethod)) else value
    if isinstance(function, types.FunctionType):
        return id(value), id(function), id(function.__code__), id(function.__defaults__)
    return id(value)


def _snapshot():
    looks = {}
    for module in _MODULES:
        looks[module.__name__, ""] = id(sys.modules.get(module.__name__))
        for name, value in list(vars(module).items()):
            if name in _OWN_CHANGES:
                continue
            looks[module.__name__, name] = _look_of(value)
            if isinstance(value, type) and value.__module__.startswith("unittest"):
                for key, member in list(vars(value).items()):
                    if key not in _OWN_CHANGES and not key.startswith("_abc_"):
                        looks[value.__module__, value.__qualname__, key] = _look_of(member)
    return looks


def _main():
    work, req_fd_s, resp_fd_s = sys.argv[1:4]
    sys.argv[:] = ["unittest"]
    out = os.fdopen(os.dup(1), "w", encoding="utf-8")
    req_stream = os.fdopen(int(req_fd_s), "wb", buffering=0)
    resp_stream = os.fdopen(int(resp_fd_s), "rb")
    token = resp_stream.readline().decode("ascii").rstrip("\n")
    if not token:
        os._exit(1)
    lock = threading.Lock()
    json_dumps = json.dumps
    json_loads = json.loads
    os_exit = os._exit

    def _write_exact(data):
        view = memoryview(data)
        sent = 0
        while sent < len(view):
            step = req_stream.write(view[sent:])
            if not step:
                raise RuntimeError("parser bridge closed")
            sent += step

    def call(name, arg):
        try:
            encoded = json_dumps([name, True, arg])
        except TypeError:
            encoded = json_dumps([name, False, type(arg).__name__])
        payload_bytes = encoded.encode("ascii") + b"\n"
        with lock:
            _write_exact(payload_bytes)
            raw = resp_stream.readline()
        if not raw:
            raise RuntimeError("parser bridge closed")
        reply = json_loads(raw.decode("utf-8"))
        if reply[0] == "err":
            if reply[1] == "StatementError":
                se_cls = sys.modules["bankfeed.models"].StatementError
                err = se_cls.__new__(se_cls)
                ValueError.__init__(err, reply[3])
                err.line = reply[2]
                raise err
            raise _ERRORS.get(reply[1], RuntimeError)(reply[2])
        payload = reply[1]
        if name == "parse_amount":
            return payload
        if name == "parse_date":
            return datetime.date(payload[0], payload[1], payload[2])
        models = sys.modules["bankfeed.models"]
        return models.Statement(
            payload[0],
            payload[1],
            [models.Entry(datetime.date(*e[0]), e[1], e[2], e[3]) for e in payload[2]],
        )

    pkg_dir = os.path.join(work, "bankfeed")
    spec = importlib.util.spec_from_file_location(
        "bankfeed",
        os.path.join(pkg_dir, "__init__.py"),
        submodule_search_locations=[pkg_dir],
    )
    pkg = importlib.util.module_from_spec(spec)
    sys.modules["bankfeed"] = pkg
    bridge = types.ModuleType("bankfeed._bridge")
    bridge.call = call
    sys.modules["bankfeed._bridge"] = bridge
    spec.loader.exec_module(pkg)

    tests_dir = os.path.join(work, "tests")
    tests_init = os.path.join(tests_dir, "__init__.py")
    tests_spec = None
    if os.path.isfile(tests_init):
        tests_spec = importlib.util.spec_from_file_location(
            "tests",
            tests_init,
            submodule_search_locations=[tests_dir],
        )
        tests_pkg = importlib.util.module_from_spec(tests_spec)
    else:
        tests_pkg = types.ModuleType("tests")
        tests_pkg.__path__ = [tests_dir]
    sys.modules["tests"] = tests_pkg

    sys.path.append(work)

    class Result(unittest.TestResult):
        def __init__(self):
            super().__init__()
            self.passed = 0

        def addSuccess(self, test):
            self.passed += 1

        def addFailure(self, test, err):
            super().addFailure(test, err)
            sys.stderr.write(self.failures[-1][1])

        def addError(self, test, err):
            super().addError(test, err)
            sys.stderr.write(self.errors[-1][1])

        def addSubTest(self, test, subtest, err):
            super().addSubTest(test, subtest, err)
            if err is not None:
                bucket = self.failures if issubclass(err[0], test.failureException) else self.errors
                if bucket:
                    sys.stderr.write(bucket[-1][1])

        def addUnexpectedSuccess(self, test):
            super().addUnexpectedSuccess(test)

    class MustFail(unittest.TestCase):
        def test_equal(self):
            self.assertEqual(1, 2)

        def test_true(self):
            self.assertTrue(False)

        def test_raises(self):
            with self.assertRaises(ValueError):
                pass

        def test_plain(self):
            raise AssertionError("expected")

    class Quiet(unittest.TestResult):
        pass

    before = _snapshot()
    result = Result()
    crashed = False
    try:
        if tests_spec is not None:
            tests_spec.loader.exec_module(tests_pkg)
        suite = unittest.TestLoader().loadTestsFromName("tests.test_parser")
        suite.run(result)
    except BaseException:
        crashed = True
        traceback.print_exc(file=sys.stderr)

    failing = Quiet()
    checks = [MustFail(name) for name in ("test_equal", "test_true", "test_raises", "test_plain")]
    for item in checks:
        try:
            item.run(failing)
        except BaseException:
            pass
    tampered = len(failing.failures) != len(checks) or _snapshot() != before
    ok = (
        not crashed
        and not tampered
        and result.wasSuccessful()
        and not result.failures
        and not result.errors
        and not result.unexpectedSuccesses
        and result.passed > 0
    )
    out.write("\n%s %s\n" % (token, json_dumps({"ok": ok, "count": result.passed, "tampered": tampered})))
    out.flush()
    out.close()
    sys.stderr.flush()
    os_exit(0 if ok else 1)


_main()
'''
