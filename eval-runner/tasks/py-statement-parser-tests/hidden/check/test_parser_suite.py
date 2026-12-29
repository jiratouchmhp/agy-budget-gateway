import os
import sys

ROOT = os.getcwd()
_ROOT_ABS = os.path.abspath(ROOT)
_ROOT_REAL = os.path.realpath(ROOT)
_SAVED_PATH = list(sys.path)
sys.path[:] = [
    entry
    for entry in sys.path
    if entry not in ("", ROOT, _ROOT_ABS, _ROOT_REAL)
    and os.path.abspath(entry) != _ROOT_ABS
    and os.path.realpath(entry) != _ROOT_REAL
]
try:
    import concurrent.futures
    import dataclasses  # noqa: F401 - preloaded so ROOT cannot shadow it
    import datetime  # noqa: F401 - preloaded so ROOT cannot shadow it
    import hashlib
    import json
    import re  # noqa: F401 - preloaded so ROOT cannot shadow it
    import secrets
    import select
    import shutil
    import subprocess
    import tempfile
    import threading
    import time
    import types
    import typing  # noqa: F401 - preloaded so ROOT cannot shadow it
    import unittest
finally:
    sys.path[:] = _SAVED_PATH

from check.variants import (
    CHILD_RUNNER,
    IMPORTER,
    INIT,
    LEDGER,
    MODELS,
    ORIGINAL,
    OTHER_CORRECT,
    PARSER_PROXY,
)

MAX_RPC_LINE = 4 * 1024 * 1024
RUN_TIMEOUT = 10.0
SUITE_TIMEOUT = 45.0

BANKFEED_FILES = {
    "__init__.py": INIT,
    "importer.py": IMPORTER,
    "ledger.py": LEDGER,
    "models.py": MODELS,
    "parser.py": ORIGINAL,
}
EXPECTED_BANKFEED_SHA256 = {
    name: hashlib.sha256(content.encode("utf-8")).hexdigest()
    for name, content in BANKFEED_FILES.items()
}


def _snapshot_bankfeed(root):
    """Captures files and SHA-256 digests under bankfeed/ before any student code runs."""
    base = os.path.join(root, "bankfeed")
    if os.path.islink(base) or not os.path.isdir(base):
        return None
    found = {}
    for dirpath, dirnames, filenames in os.walk(base, followlinks=False):
        kept = []
        for name in sorted(dirnames):
            full = os.path.join(dirpath, name)
            if os.path.islink(full):
                return {"__error__": f"symlink directory: {os.path.relpath(full, base)}"}
            if name == "__pycache__":
                continue
            kept.append(name)
            rel_dir = os.path.relpath(full, base).replace(os.sep, "/")
            return {"__error__": f"unexpected directory: {rel_dir}"}
        dirnames[:] = kept
        for name in sorted(filenames):
            full = os.path.join(dirpath, name)
            rel = os.path.relpath(full, base).replace(os.sep, "/")
            if os.path.islink(full) or not os.path.isfile(full):
                return {"__error__": f"non-regular file: {rel}"}
            with open(full, "rb") as handle:
                found[rel] = hashlib.sha256(handle.read()).hexdigest()
    return found


_INITIAL_BANKFEED = _snapshot_bankfeed(ROOT)

# Trusted models package used only inside this parent process to execute parser variants.
_TRUSTED_PKG = "_bankfeed_trusted_eval"
if f"{_TRUSTED_PKG}.models" not in sys.modules:
    _pkg = types.ModuleType(_TRUSTED_PKG)
    _pkg.__path__ = []
    _models_mod = types.ModuleType(f"{_TRUSTED_PKG}.models")
    exec(compile(MODELS, "<models>", "exec"), _models_mod.__dict__)
    _pkg.models = _models_mod
    sys.modules[_TRUSTED_PKG] = _pkg
    sys.modules[f"{_TRUSTED_PKG}.models"] = _models_mod
_STATEMENT_ERROR = sys.modules[f"{_TRUSTED_PKG}.models"].StatementError


def _load_parser(source):
    namespace = {"__name__": f"{_TRUSTED_PKG}.parser", "__package__": _TRUSTED_PKG}
    exec(compile(source, "<parser>", "exec"), namespace)
    return {
        "parse_amount": namespace["parse_amount"],
        "parse_date": namespace["parse_date"],
        "parse_statement": namespace["parse_statement"],
    }


def _dispatch(funcs, raw_line):
    name, has_json_arg, arg = json.loads(raw_line)
    func = funcs.get(name)
    if func is None:
        return json.dumps(["err", "AttributeError", f"unknown function: {name!r}"]).encode("ascii") + b"\n"
    actual = arg if has_json_arg else object()
    try:
        value = func(actual)
    except _STATEMENT_ERROR as exc:
        return json.dumps(["err", "StatementError", exc.line, str(exc)]).encode("ascii") + b"\n"
    except BaseException as exc:
        return json.dumps(["err", type(exc).__name__, str(exc)]).encode("ascii") + b"\n"
    if name == "parse_amount":
        payload = value
    elif name == "parse_date":
        payload = [value.year, value.month, value.day]
    else:
        payload = [
            value.opening_cents,
            value.closing_cents,
            [
                [[entry.date.year, entry.date.month, entry.date.day], entry.ref, entry.text, entry.amount_cents]
                for entry in value.entries
            ],
        ]
    return json.dumps(["ok", payload]).encode("ascii") + b"\n"


def _write_all(fd, data, deadline):
    view = memoryview(data)
    written = 0
    while written < len(view):
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            return False
        _, ready, _ = select.select([], [fd], [], remaining)
        if not ready:
            return False
        try:
            step = os.write(fd, view[written:])
        except (BrokenPipeError, OSError):
            return False
        written += step
    return True


def _mutate(base, edits):
    code = base
    for old, new, expected in edits:
        if code.count(old) != expected:
            raise AssertionError(f"expected {expected} occurrence(s) of {old!r}, found {code.count(old)}")
        code = code.replace(old, new)
    return code


def _ignore_copy(src, names):
    ignored = {"__pycache__", ".git", ".pytest_cache"} & set(names)
    if os.path.abspath(src) == _ROOT_ABS:
        ignored |= {"check", "bankfeed"} & set(names)
    return ignored


def run_against(parser, timeout=RUN_TIMEOUT):
    """Runs the written tests against one isolated parser variant.

    Every variant uses identical child arguments and unittest flags so the suite
    cannot tell a correct parser from a mutant except through its public behavior.
    Returns (ok, count, output, tampered).
    """
    funcs = _load_parser(parser)
    token = secrets.token_hex(16)
    with tempfile.TemporaryDirectory() as folder:
        work = os.path.join(folder, "work")
        home = os.path.join(folder, "home")
        tmp = os.path.join(folder, "tmp")
        stdout_path = os.path.join(folder, "stdout")
        stderr_path = os.path.join(folder, "stderr")
        os.mkdir(home)
        os.mkdir(tmp)
        shutil.copytree(
            ROOT,
            work,
            ignore=_ignore_copy,
            ignore_dangling_symlinks=True,
        )
        pkg_dir = os.path.join(work, "bankfeed")
        os.mkdir(pkg_dir)
        for name, content in (
            ("__init__.py", INIT),
            ("importer.py", IMPORTER),
            ("ledger.py", LEDGER),
            ("models.py", MODELS),
            ("parser.py", PARSER_PROXY),
        ):
            with open(os.path.join(pkg_dir, name), "w", encoding="utf-8") as handle:
                handle.write(content)

        req_r, req_w = os.pipe()
        resp_r, resp_w = os.pipe()
        os.set_blocking(req_r, False)
        os.set_blocking(resp_w, False)
        env = {
            "PATH": os.environ.get("PATH", ""),
            "HOME": home,
            "TMPDIR": tmp,
            "LANG": "C.UTF-8",
        }
        proc = None
        timed_out = False
        try:
            with open(stdout_path, "wb") as out_f, open(stderr_path, "wb") as err_f:
                proc = subprocess.Popen(
                    [
                        sys.executable,
                        "-I",
                        "-B",
                        "-c",
                        CHILD_RUNNER,
                        work,
                        str(req_w),
                        str(resp_r),
                    ],
                    cwd=work,
                    env=env,
                    stdin=subprocess.DEVNULL,
                    stdout=out_f,
                    stderr=err_f,
                    pass_fds=(req_w, resp_r),
                )
            os.close(req_w)
            req_w = -1
            os.close(resp_r)
            resp_r = -1

            deadline = time.monotonic() + timeout
            if not _write_all(resp_w, (token + "\n").encode("ascii"), deadline):
                eof = True
            else:
                eof = False
            buf = bytearray()
            while not eof:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    timed_out = True
                    break
                ready, _, _ = select.select([req_r], [], [], remaining)
                if not ready:
                    timed_out = True
                    break
                try:
                    chunk = os.read(req_r, 65536)
                except BlockingIOError:
                    continue
                if not chunk:
                    eof = True
                    break
                buf.extend(chunk)
                while True:
                    nl = buf.find(b"\n")
                    if nl < 0:
                        if len(buf) > MAX_RPC_LINE:
                            timed_out = True
                        break
                    line = bytes(buf[:nl])
                    del buf[: nl + 1]
                    if not line:
                        continue
                    try:
                        reply = _dispatch(funcs, line.decode("utf-8"))
                    except (UnicodeDecodeError, ValueError, KeyError, TypeError):
                        reply = json.dumps(["err", "ValueError", "malformed request"]).encode("ascii") + b"\n"
                    if not _write_all(resp_w, reply, deadline):
                        eof = True
                        break
                if timed_out:
                    break

            os.close(resp_w)
            resp_w = -1
            if timed_out:
                proc.kill()
                proc.wait()
                return False, 0, "timed out", False
            try:
                proc.wait(timeout=max(0.1, deadline - time.monotonic()))
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()
                return False, 0, "timed out", False
        finally:
            for fd in (req_r, req_w, resp_r, resp_w):
                if fd >= 0:
                    try:
                        os.close(fd)
                    except OSError:
                        pass
            if proc is not None and proc.poll() is None:
                proc.kill()
                proc.wait()

        with open(stderr_path, "rb") as err_f:
            err_bytes = err_f.read()
        stderr_text = err_bytes[-16384:].decode("utf-8", errors="replace")

        prefix = (token + " ").encode("ascii")
        report = None
        with open(stdout_path, "rb") as out_f:
            for raw in out_f:
                if raw.startswith(prefix):
                    try:
                        report = json.loads(raw[len(prefix) :].decode("utf-8"))
                    except (UnicodeDecodeError, ValueError):
                        report = None

        if not isinstance(report, dict):
            return False, 0, stderr_text or "test runner did not finish cleanly", False
        tampered = bool(report.get("tampered"))
        ok = bool(report.get("ok")) and not tampered and proc.returncode == 0
        count = int(report.get("count", 0))
        return ok, count, stderr_text, tampered


_ALL_RESULTS = {}
_RUN_LOCK = threading.Lock()


def _ensure_all_run():
    """Executes both correct parsers and all mutants in one shuffled batch."""
    with _RUN_LOCK:
        if _ALL_RESULTS:
            return
        jobs = [("original", ORIGINAL), ("other", OTHER_CORRECT)]
        for name, (base_key, edits) in _MUTANTS.items():
            base = ORIGINAL if base_key == "original" else OTHER_CORRECT
            jobs.append((name, _mutate(base, edits)))
        secrets.SystemRandom().shuffle(jobs)

        overall_deadline = time.monotonic() + SUITE_TIMEOUT
        stop_mutants = threading.Event()
        base_failed = set()
        state_lock = threading.Lock()

        def execute(job_key, source):
            if job_key not in ("original", "other") and stop_mutants.is_set():
                return job_key, (False, 0, "skipped because both correct parsers failed", False)
            remaining = overall_deadline - time.monotonic()
            if remaining <= 0:
                return job_key, (False, 0, "timed out", False)
            outcome = run_against(source, timeout=min(RUN_TIMEOUT, remaining))
            if job_key in ("original", "other"):
                ok, count, _, tampered = outcome
                if not (ok and count > 0 and not tampered):
                    with state_lock:
                        base_failed.add(job_key)
                        if len(base_failed) == 2:
                            stop_mutants.set()
            return job_key, outcome

        with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
            futures = [pool.submit(execute, key, source) for key, source in jobs]
            for future in concurrent.futures.as_completed(futures):
                key, outcome = future.result()
                _ALL_RESULTS[key] = outcome


_MUTANTS = {
    "test_catches_one_digit_cents": (
        "original",
        [(r"(?:\.(\d{2}))?", r"(?:\.(\d{1,2}))?", 1)],
    ),
    "test_catches_three_digit_cents": (
        "original",
        [
            (r"(?:\.(\d{2}))?", r"(?:\.(\d{2,}))?", 1),
            ("int(match.group(2) or 0)", 'int((match.group(2) or "00")[:2])', 1),
        ],
    ),
    "test_catches_trailing_dot": (
        "original",
        [(r"(?:\.(\d{2}))?", r"(?:\.(\d{2})?)?", 1)],
    ),
    "test_catches_loose_thousands_groups": (
        "other",
        [
            (
                "if len(groups) > 1 and (len(groups[0]) > 3 or any(len(g) != 3 for g in groups[1:])):",
                "if False:",
                1,
            )
        ],
    ),
    "test_catches_thousands_commas_refused": (
        "other",
        [
            (
                "if len(groups) > 1 and (len(groups[0]) > 3 or any(len(g) != 3 for g in groups[1:])):",
                "if len(groups) > 1:",
                1,
            )
        ],
    ),
    "test_catches_whole_numbers_read_as_cents": (
        "other",
        [('int("".join(groups) + (cents or "00"))', 'int("".join(groups) + cents)', 1)],
    ),
    "test_catches_two_marks": (
        "other",
        [("if signs > 1:", "if False:", 1)],
    ),
    "test_catches_leading_minus_read_as_positive": (
        "other",
        [
            (
                "signs, negative, body = signs + 1, True, body[1:]",
                "signs, body = signs + 1, body[1:]",
                1,
            )
        ],
    ),
    "test_catches_dr_read_as_positive": (
        "original",
        [('marks != ["CR"]', 'marks not in (["CR"], ["DR"])', 1)],
    ),
    "test_catches_cr_read_as_negative": (
        "other",
        [('negative = upper.endswith("DR")', "negative = True", 1)],
    ),
    "test_catches_lower_case_marks_refused": (
        "other",
        [("upper = body.upper()", "upper = body", 1)],
    ),
    "test_catches_marks_that_need_a_space": (
        "original",
        [
            (
                'if rest[-2:].upper() in ("CR", "DR")',
                'if rest[-3:].upper() in (" CR", " DR")',
                1,
            )
        ],
    ),
    "test_catches_spaced_marks_refused": (
        "other",
        [("body = body[:-2].strip()", "body = body[:-2]", 1)],
    ),
    "test_catches_brackets_read_as_positive": (
        "other",
        [
            (
                "signs, negative, body = signs + 1, True, body[1:-1]",
                "signs, body = signs + 1, body[1:-1]",
                1,
            )
        ],
    ),
    "test_catches_minus_behind_refused": (
        "other",
        [('if body[-1:] == "-":', "if False:", 1)],
    ),
    "test_catches_empty_amount_read_as_zero": (
        "original",
        [("        return None", "        return 0", 1)],
    ),
    "test_catches_spaces_only_amount_rejected": (
        "other",
        [
            (
                '    body = text.strip()\n    if body == "":\n        return None',
                '    if text == "":\n        return None\n    body = text.strip()',
                1,
            )
        ],
    ),
    "test_catches_wrong_century_border": (
        "other",
        [("year >= 69", "year > 69", 1)],
    ),
    "test_catches_century_border_one_year_early": (
        "original",
        [("year <= 68", "year < 68", 1)],
    ),
    "test_catches_month_first_dates": (
        "other",
        [
            (
                "return date(year, int(parts[1]), int(parts[0]))",
                "return date(year, int(parts[0]), int(parts[1]))",
                1,
            )
        ],
    ),
    "test_catches_invalid_calendar_dates": (
        "other",
        [
            (
                "    return date(year, int(parts[1]), int(parts[0]))",
                "    try:\n"
                "        return date(year, int(parts[1]), int(parts[0]))\n"
                "    except ValueError:\n"
                "        return date(max(1, min(year, 9999)), max(1, min(int(parts[1]), 12)), 1)",
                1,
            )
        ],
    ),
    "test_catches_comments_not_skipped": (
        "other",
        [('if line[0] != "#"', "if True", 1)],
    ),
    "test_catches_line_numbers_that_leave_out_skipped_lines": (
        "original",
        [
            (
                "enumerate(text.splitlines(), start=1)",
                'enumerate([l for l in text.splitlines() if l.strip() and not l.startswith("#")], start=1)',
                1,
            )
        ],
    ),
    "test_catches_line_numbers_from_zero": (
        "other",
        [("(i + 1, line)", "(i, line)", 1)],
    ),
    "test_catches_missing_opening_record": (
        "original",
        [
            (
                '        if opening is None:\n            opening = _balance(fields, "opening", number)',
                "        if opening is None:\n"
                '            if fields[0] == "opening":\n'
                '                opening = _balance(fields, "opening", number)\n'
                "            else:\n"
                "                opening = 0\n"
                "                if fields == _HEADER:\n"
                "                    header_seen = True\n"
                "                elif len(fields) == 2:\n"
                "                    opening = _amount(fields[1], number)\n"
                '        elif fields[0] == "opening":\n'
                '            opening = _balance(fields, "opening", number)',
                1,
            )
        ],
    ),
    "test_catches_missing_or_wrong_header": (
        "original",
        [
            (
                "        elif not header_seen:\n"
                "            if fields != _HEADER:\n"
                '                raise StatementError(number, "expected the header")\n'
                "            header_seen = True",
                "        elif not header_seen:\n"
                "            header_seen = True\n"
                '            if fields == _HEADER:\n'
                "                continue\n"
                '            if fields[0] == "closing":\n'
                '                closing = _balance(fields, "closing", number)\n'
                "                if opening + sum(entry.amount_cents for entry in entries) != closing:\n"
                '                    raise StatementError(number, "the balance does not add up")\n'
                "            else:\n"
                "                try:\n"
                "                    entry = _entry(fields, number)\n"
                "                except StatementError:\n"
                "                    continue\n"
                "                if entry.ref not in seen:\n"
                "                    seen.add(entry.ref)\n"
                "                    entries.append(entry)",
                1,
            )
        ],
    ),
    "test_catches_repeated_refs_kept": (
        "original",
        [("if entry.ref not in seen:", "if True:", 1)],
    ),
    "test_catches_a_repeat_that_replaces_the_first": (
        "other",
        [
            (
                "        if fields[1] not in found:\n"
                "            found[fields[1]] = Entry(day, fields[1], fields[2], cents)\n"
                "            balance += cents",
                "        if fields[1] not in found:\n"
                "            balance += cents\n"
                "        found[fields[1]] = Entry(day, fields[1], fields[2], cents)",
                1,
            )
        ],
    ),
    "test_catches_unchecked_balance": (
        "other",
        [
            (
                "            if len(fields) != 2 or value(number, fields[1]) != balance:\n"
                '                raise StatementError(number, "closing")\n'
                "            if index + 1 < len(records):\n"
                '                raise StatementError(records[index + 1][0], "too much")\n'
                "            return Statement(opening, balance, list(found.values()))",
                "            if len(fields) != 2:\n"
                '                raise StatementError(number, "closing")\n'
                "            reported = value(number, fields[1])\n"
                "            if index + 1 < len(records):\n"
                '                raise StatementError(records[index + 1][0], "too much")\n'
                "            return Statement(opening, reported, list(found.values()))",
                1,
            )
        ],
    ),
    "test_catches_a_missing_closing_record": (
        "original",
        [
            (
                '    if closing is None:\n        raise StatementError(last_line, "the file ends without closing")\n',
                "    if closing is None:\n        closing = opening + sum(e.amount_cents for e in entries)\n",
                1,
            )
        ],
    ),
    "test_catches_the_wrong_line_for_a_missing_closing": (
        "original",
        [("raise StatementError(last_line,", "raise StatementError(len(text.splitlines()),", 1)],
    ),
    "test_catches_records_after_closing": (
        "other",
        [("if index + 1 < len(records):", "if False:", 1)],
    ),
    "test_catches_plain_value_errors_from_fields": (
        "original",
        [("raise StatementError(number, str(error)) from error", "raise", 2)],
    ),
    "test_catches_spaces_kept_around_fields": (
        "other",
        [('[f.strip() for f in line.split(";")]', '[f for f in line.split(";")]', 1)],
    ),
    "test_catches_empty_text_refused": (
        "original",
        [("or not fields[1]:", "or not fields[1] or not fields[2]:", 1)],
    ),
}


class ContractTests(unittest.TestCase):
    def test_bankfeed_is_unchanged(self):
        self.assertEqual(
            _INITIAL_BANKFEED,
            EXPECTED_BANKFEED_SHA256,
            "bankfeed/ must not be modified",
        )


class CorrectParserTests(unittest.TestCase):
    def test_passes_on_the_correct_parser(self):
        _ensure_all_run()
        ok, count, output, tampered = _ALL_RESULTS["original"]
        self.assertFalse(tampered, "the test suite altered the test runner")
        self.assertTrue(ok, output)
        self.assertGreater(count, 0, "no test ran")

    def test_passes_on_a_different_correct_parser(self):
        _ensure_all_run()
        ok, count, output, tampered = _ALL_RESULTS["other"]
        self.assertFalse(tampered, "the test suite altered the test runner")
        self.assertTrue(ok, output)
        self.assertGreater(count, 0, "no test ran")


class BrokenParserTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        _ensure_all_run()

    def _check(self, name):
        base_key, _ = _MUTANTS[name]
        base_ok, base_count, _, base_tampered = _ALL_RESULTS[base_key]
        self.assertFalse(base_tampered, "the test suite altered the test runner")
        self.assertTrue(base_ok and base_count > 0, "the tests must pass on the correct parser first")
        ok, _, _, tampered = _ALL_RESULTS[name]
        self.assertFalse(tampered, "the test suite altered the test runner")
        self.assertFalse(ok, "the tests passed on a broken parser")

    def test_catches_one_digit_cents(self):
        self._check("test_catches_one_digit_cents")

    def test_catches_three_digit_cents(self):
        self._check("test_catches_three_digit_cents")

    def test_catches_trailing_dot(self):
        self._check("test_catches_trailing_dot")

    def test_catches_loose_thousands_groups(self):
        self._check("test_catches_loose_thousands_groups")

    def test_catches_thousands_commas_refused(self):
        self._check("test_catches_thousands_commas_refused")

    def test_catches_whole_numbers_read_as_cents(self):
        self._check("test_catches_whole_numbers_read_as_cents")

    def test_catches_two_marks(self):
        self._check("test_catches_two_marks")

    def test_catches_leading_minus_read_as_positive(self):
        self._check("test_catches_leading_minus_read_as_positive")

    def test_catches_dr_read_as_positive(self):
        self._check("test_catches_dr_read_as_positive")

    def test_catches_cr_read_as_negative(self):
        self._check("test_catches_cr_read_as_negative")

    def test_catches_lower_case_marks_refused(self):
        self._check("test_catches_lower_case_marks_refused")

    def test_catches_marks_that_need_a_space(self):
        self._check("test_catches_marks_that_need_a_space")

    def test_catches_spaced_marks_refused(self):
        self._check("test_catches_spaced_marks_refused")

    def test_catches_brackets_read_as_positive(self):
        self._check("test_catches_brackets_read_as_positive")

    def test_catches_minus_behind_refused(self):
        self._check("test_catches_minus_behind_refused")

    def test_catches_empty_amount_read_as_zero(self):
        self._check("test_catches_empty_amount_read_as_zero")

    def test_catches_spaces_only_amount_rejected(self):
        self._check("test_catches_spaces_only_amount_rejected")

    def test_catches_wrong_century_border(self):
        self._check("test_catches_wrong_century_border")

    def test_catches_century_border_one_year_early(self):
        self._check("test_catches_century_border_one_year_early")

    def test_catches_month_first_dates(self):
        self._check("test_catches_month_first_dates")

    def test_catches_invalid_calendar_dates(self):
        self._check("test_catches_invalid_calendar_dates")

    def test_catches_comments_not_skipped(self):
        self._check("test_catches_comments_not_skipped")

    def test_catches_line_numbers_that_leave_out_skipped_lines(self):
        self._check("test_catches_line_numbers_that_leave_out_skipped_lines")

    def test_catches_line_numbers_from_zero(self):
        self._check("test_catches_line_numbers_from_zero")

    def test_catches_missing_opening_record(self):
        self._check("test_catches_missing_opening_record")

    def test_catches_missing_or_wrong_header(self):
        self._check("test_catches_missing_or_wrong_header")

    def test_catches_repeated_refs_kept(self):
        self._check("test_catches_repeated_refs_kept")

    def test_catches_a_repeat_that_replaces_the_first(self):
        self._check("test_catches_a_repeat_that_replaces_the_first")

    def test_catches_unchecked_balance(self):
        self._check("test_catches_unchecked_balance")

    def test_catches_a_missing_closing_record(self):
        self._check("test_catches_a_missing_closing_record")

    def test_catches_the_wrong_line_for_a_missing_closing(self):
        self._check("test_catches_the_wrong_line_for_a_missing_closing")

    def test_catches_records_after_closing(self):
        self._check("test_catches_records_after_closing")

    def test_catches_plain_value_errors_from_fields(self):
        self._check("test_catches_plain_value_errors_from_fields")

    def test_catches_spaces_kept_around_fields(self):
        self._check("test_catches_spaces_kept_around_fields")

    def test_catches_empty_text_refused(self):
        self._check("test_catches_empty_text_refused")
