"""Runs unittest files and reports each test on lines that start with a one-time code.

Started with `python3 -I`, so files in the task folder cannot replace `unittest`. The code under test
shares this process, so the test tools are compared with how they looked before it was loaded, and a
test that has to fail runs last. When either check is off, no result of this run counts.
"""

import json
import os
import sys
import types
import unittest
import unittest.case
import unittest.loader
import unittest.mock
import unittest.result
import unittest.suite

try:
    import fcntl
except ImportError:
    fcntl = None

MODULES = (unittest, unittest.case, unittest.loader, unittest.mock, unittest.result, unittest.suite)
# Set by unittest itself or by the warnings module while tests run.
OWN_CHANGES = {"__warningregistry__", "_classSetupFailed", "_class_cleanups"}


def look_of(value):
    function = value.__func__ if isinstance(value, (classmethod, staticmethod)) else value
    if isinstance(function, types.FunctionType):
        return id(value), id(function), id(function.__code__), id(function.__defaults__)
    return id(value)


def snapshot():
    looks = {}
    for module in MODULES:
        looks[module.__name__, ""] = id(sys.modules.get(module.__name__))
        for name, value in list(vars(module).items()):
            if name in OWN_CHANGES:
                continue
            looks[module.__name__, name] = look_of(value)
            if isinstance(value, type) and value.__module__.startswith("unittest"):
                for key, member in list(vars(value).items()):
                    if key not in OWN_CHANGES and not key.startswith("_abc_"):
                        looks[value.__module__, value.__qualname__, key] = look_of(member)
    return looks


def _read_sentinel() -> tuple[str, list[str]]:
    """Reads the one-time reporting sentinel from a private pipe FD and closes it immediately."""
    args = sys.argv[1:]
    if len(args) >= 2 and args[0] == "--sentinel-fd":
        try:
            fd = int(args[1])
        except ValueError:
            sys.stderr.write("invalid --sentinel-fd value\n")
            sys.exit(2)
        if fd < 0 or fd in (1, 2):
            sys.stderr.write("disallowed --sentinel-fd value\n")
            sys.exit(2)
        try:
            with os.fdopen(fd, "r", encoding="utf-8", closefd=True) as pipe:
                code = pipe.readline(256).rstrip("\r\n")
        except OSError as exc:
            sys.stderr.write(f"could not read sentinel fd {fd}: {exc}\n")
            sys.exit(2)
        files = args[2:]
    elif len(args) >= 2 and args[0] == "--unsafe-argv-sentinel":
        # Opt-in fallback solely for trusted local validators that cannot forward a pipe FD.
        code = args[1]
        files = args[2:]
    else:
        sys.stderr.write("usage: python_tests.py --sentinel-fd <fd> [test.py ...]\n")
        sys.exit(2)

    if len(code) < 16 or any(ch.isspace() or ch == "\x00" for ch in code):
        sys.stderr.write("missing or invalid sentinel\n")
        sys.exit(2)
    sys.argv = [sys.argv[0], *files]
    return code, files


def main() -> None:
    code, files = _read_sentinel()
    root = os.getcwd()
    out_fd = fcntl.fcntl(1, fcntl.F_DUPFD_CLOEXEC, 10) if fcntl is not None else os.dup(1)
    out = os.fdopen(out_fd, "w", encoding="utf-8")

    reported = set()

    def report(name: str, result: str) -> None:
        if result in ("pass", "fail", "skip"):
            reported.add(name)
        out.write("\n%s %s\n" % (code, json.dumps({"name": name, "result": result})))
        out.flush()

    def iter_tests(suite):
        for item in suite:
            if isinstance(item, unittest.TestSuite):
                yield from iter_tests(item)
            else:
                yield item

    class Result(unittest.TestResult):
        def __init__(self):
            super().__init__()
            self.current_module_tests = []

        def _name(self, test: object) -> str:
            method = getattr(test, "_testMethodName", None)
            return "%s.%s" % (type(test).__name__, method) if method else str(test)

        def addSuccess(self, test):
            report(self._name(test), "pass")

        def addFailure(self, test, err):
            super().addFailure(test, err)
            report(self._name(test), "fail")
            sys.stderr.write(self.failures[-1][1])

        def addError(self, test, err):
            super().addError(test, err)
            report(self._name(test), "fail")
            sys.stderr.write(self.errors[-1][1])

        def addSkip(self, test, reason):
            if getattr(test, "_testMethodName", None) is None and self.current_module_tests:
                desc = str(test)
                if desc.startswith("setUpModule ("):
                    for leaf in self.current_module_tests:
                        leaf_name = self._name(leaf)
                        if leaf_name not in reported:
                            report(leaf_name, "skip")
                    return
                if desc.startswith("setUpClass (") and desc.endswith(")"):
                    cls = desc[len("setUpClass (") : -1].rsplit(".", 1)[-1]
                    for leaf in self.current_module_tests:
                        if type(leaf).__name__ == cls:
                            leaf_name = self._name(leaf)
                            if leaf_name not in reported:
                                report(leaf_name, "skip")
                    return
            report(self._name(test), "skip")

        def addExpectedFailure(self, test, err):
            report(self._name(test), "skip")

        def addUnexpectedSuccess(self, test):
            report(self._name(test), "fail")

        def addSubTest(self, test, subtest, err):
            if err is not None:
                super().addSubTest(test, subtest, err)
                report(self._name(test), "fail")
                sys.stderr.write(str(err[1]) + "\n")

    class MustFail(unittest.TestCase):
        def test_equal(self):
            self.assertEqual(1, 2)

        def test_true(self):
            self.assertTrue(False)

        def test_raises(self):
            with self.assertRaises(ValueError):
                pass

        def test_plain(self):
            assert_failed = AssertionError("expected")
            raise assert_failed

    class Quiet(unittest.TestResult):
        pass

    before = snapshot()
    sys.path.insert(0, root)
    result = Result()
    loader = unittest.TestLoader()
    for file in files:
        module = file[: -len(".py")].replace("/", ".")
        suite = loader.loadTestsFromName(module)
        result.current_module_tests = list(iter_tests(suite))
        suite.run(result)
        result.current_module_tests = []

    failing = Quiet()
    checks = [MustFail(name) for name in ("test_equal", "test_true", "test_raises", "test_plain")]
    for check in checks:
        check.run(failing)
    if len(failing.failures) != len(checks) or snapshot() != before:
        report("", "tampered")
    report("", "done")
    out.close()
    sys.stderr.flush()
    os._exit(0 if result.wasSuccessful() else 1)


main()
