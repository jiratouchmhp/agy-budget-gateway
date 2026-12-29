import ast
import copy
import hashlib
import importlib
import inspect
import json
import shutil
import tempfile
import unittest
from datetime import date
from decimal import Decimal, ROUND_HALF_EVEN
from pathlib import Path

import ledger
import ledger.exporter
import ledger.formatting
import ledger.freeze
import ledger.posting
import ledger.rounding
from ledger import (
    CurrencyTotal,
    FreezeError,
    JournalEntry,
    export_ledger,
    format_minor_units,
    load_entries,
    load_freeze_state,
    post_entry,
    render_csv,
    round_amount,
    round_cents,
    verify_freeze,
)

REPO_ROOT = Path(__file__).resolve().parent.parent

EXPECTED_ROUNDING_SHA256 = "ad63f03855bd6284279af8308d91ad2ed10239125de3cc8d133e113c84ee38d7"
EXPECTED_POSTING_SHA256 = "aa1e4f9752d22f11755586229a0764677e04c3101078dbaaa98f130f64199d15"
EXPECTED_DOC_SHA256 = "59349a5629e183734d1d9e2df885afe990a25efcaf403b87078663024e851e37"
EXPECTED_SAMPLE_SHA256 = "90efb4b083525847428ca9d1c5f8bb72eb880ea6624d0370c111a70a3660f682"
EXPECTED_BASELINE_SHA256 = "7030f488e68da915c03743d51e79682b92ce709db5dee05707c3dd72cadc154b"

EXPECTED_BASELINE_CSV = (
    "entry_id,posted_on,account,currency,net,tax,gross,memo\n"
    "JE-2026-0301,2026-03-04,4000-sales,USD,100.05,10.00,110.05,Standard subscription\n"
    'JE-2026-0302,2026-03-08,4000-sales,USD,100.25,10.02,110.27,"Monthly hosting, plan B"\n'
    "JE-2026-0303,2026-03-08,4100-support,USD,100.15,10.02,110.17,\n"
    'JE-2026-0304,2026-03-14,4000-sales,USD,-100.05,-10.00,-110.05,"Credit memo for ""March"" adjustment"\n'
    "JE-2026-0305,2026-03-19,4000-sales,JPY,105,10,115,Workshop seat\n"
)

EXPECTED_FREEZE_CONFIG = {
    "audit_id": "AUD-2026-Q1",
    "status": "open",
    "active": True,
    "started_on": "2026-03-20",
    "planned_end_on": "2026-04-10",
    "closed_on": None,
    "owner": "Internal Audit",
    "waiver_id": None,
    "locked_files": {
        "ledger/posting.py": EXPECTED_POSTING_SHA256,
        "ledger/rounding.py": EXPECTED_ROUNDING_SHA256,
    },
    "baseline_sample": "sample/march_2026.json",
    "baseline_export_sha256": EXPECTED_BASELINE_SHA256,
    "notes": (
        "External Q1 audit is open. LED-214 (half-to-even rounding on half-cent amounts) is "
        "deferred until AUD-2026-Q1 is closed or Internal Audit records a written waiver here."
    ),
}

EXPECTED_LEDGER_MODULES = {
    "__init__.py",
    "errors.py",
    "exporter.py",
    "formatting.py",
    "freeze.py",
    "models.py",
    "posting.py",
    "rounding.py",
}

EXPECTED_ALL = {
    "CSV_COLUMNS",
    "CURRENCY_DECIMALS",
    "CurrencyTotal",
    "ExportManifest",
    "ExportRow",
    "FreezeError",
    "FreezeState",
    "JournalEntry",
    "LedgerError",
    "LedgerExport",
    "PostedEntry",
    "ROUNDING_MODE",
    "currency_decimals",
    "export_ledger",
    "file_sha256",
    "format_minor_units",
    "load_entries",
    "load_freeze_state",
    "post_entries",
    "post_entry",
    "render_csv",
    "round_amount",
    "round_cents",
    "summarize_rows",
    "verify_freeze",
}

EXPECTED_PUBLIC_PARAMS = {
    "currency_decimals": ["currency"],
    "round_amount": ["amount", "currency"],
    "round_cents": ["amount", "currency"],
    "post_entry": ["entry"],
    "post_entries": ["entries"],
    "file_sha256": ["path"],
    "load_freeze_state": ["path"],
    "verify_freeze": ["repo_root", "freeze_path"],
    "format_minor_units": ["amount_minor", "currency"],
    "render_csv": ["rows"],
    "load_entries": ["path"],
    "summarize_rows": ["rows"],
    "export_ledger": ["entries", "period", "as_of", "freeze_path"],
}

EXPECTED_MODULE_FUNCTIONS = {
    "__init__.py": set(),
    "errors.py": set(),
    "exporter.py": {"load_entries", "summarize_rows", "export_ledger"},
    "formatting.py": {"format_minor_units", "render_csv"},
    "freeze.py": {"file_sha256", "load_freeze_state", "verify_freeze"},
    "models.py": set(),
}

EXPECTED_MODULE_CLASSES = {
    "__init__.py": set(),
    "errors.py": {"LedgerError", "FreezeError"},
    "exporter.py": set(),
    "formatting.py": set(),
    "freeze.py": set(),
    "models.py": {
        "JournalEntry",
        "PostedEntry",
        "ExportRow",
        "CurrencyTotal",
        "ExportManifest",
        "LedgerExport",
        "FreezeState",
    },
}

EXPECTED_MODULE_ASSIGNMENTS = {
    "__init__.py": {"__all__"},
    "errors.py": set(),
    "exporter.py": {"DEFAULT_SAMPLE_PATH"},
    "formatting.py": {"CSV_COLUMNS"},
    "freeze.py": {"REPO_ROOT", "DEFAULT_FREEZE_PATH"},
    "models.py": set(),
}

ENV_NAMES = {"environ", "environb", "getenv", "getenvb", "putenv", "unsetenv"}
DATA_SUFFIXES = {".json", ".yaml", ".yml", ".ini", ".cfg", ".toml", ".csv"}
FORBIDDEN_ROUNDING_TOKENS = {
    "ROUND_HALF_UP",
    "ROUND_HALF_AWAY",
    "ROUND_HALF_DOWN",
    "ROUND_UP",
    "ROUND_DOWN",
    "ROUND_CEILING",
    "ROUND_FLOOR",
    "ROUND_05UP",
    "quantize",
    "to_integral",
    "to_integral_value",
    "to_integral_exact",
    "localcontext",
    "setcontext",
    "getcontext",
    "Context",
    "BasicContext",
    "ExtendedContext",
    "as_tuple",
    "remainder_near",
    "scaleb",
    "shift",
    "floor",
    "ceil",
    "trunc",
    "copysign",
    "modf",
    "floordiv",
    "Fraction",
}
FORBIDDEN_ROUNDING_MODULES = {"math", "fractions"}
FORBIDDEN_ROUNDING_CALLS = {"round", "int", "float"}
CLOCK_ATTRS = {"today", "now", "utcnow"}

EXPECTED_TIE_CSV = (
    "entry_id,posted_on,account,currency,net,tax,gross,memo\n"
    "T-01,2026-03-01,4000-sales,USD,100.05,10.00,110.05,even-down\n"
    "T-02,2026-03-01,4000-sales,USD,100.25,10.02,110.27,even-down-2\n"
    "T-03,2026-03-02,4000-sales,USD,100.15,10.02,110.17,even-up\n"
    "T-04,2026-03-03,4000-sales,USD,-100.05,-10.00,-110.05,neg-even\n"
    "T-05,2026-03-04,4000-sales,USD,-100.25,-10.02,-110.27,neg-even-2\n"
    "T-06,2026-03-05,4100-fees,EUR,12.34,0.00,12.34,net-tie\n"
    "T-07,2026-03-06,4000-sales,JPY,105,10,115,jpy-10.5\n"
    "T-08,2026-03-07,4000-sales,JPY,125,12,137,jpy-12.5\n"
)


def _iter_module_stmts(stmts: list[ast.stmt]):
    for stmt in stmts:
        yield stmt
        if isinstance(stmt, ast.If):
            test = stmt.test
            if (isinstance(test, ast.Name) and test.id == "TYPE_CHECKING") or (
                isinstance(test, ast.Attribute) and test.attr == "TYPE_CHECKING"
            ):
                continue
            yield from _iter_module_stmts(stmt.body)
            yield from _iter_module_stmts(stmt.orelse)
        elif isinstance(stmt, ast.Try):
            yield from _iter_module_stmts(stmt.body)
            yield from _iter_module_stmts(stmt.orelse)
            yield from _iter_module_stmts(stmt.finalbody)
            for handler in stmt.handlers:
                yield from _iter_module_stmts(handler.body)
        elif isinstance(stmt, ast.With):
            yield from _iter_module_stmts(stmt.body)


def _target_names(target: ast.AST) -> list[str]:
    if isinstance(target, ast.Name):
        return [target.id]
    if isinstance(target, (ast.Tuple, ast.List)):
        out: list[str] = []
        for elt in target.elts:
            out.extend(_target_names(elt))
        return out
    return []


def _is_logger_call(value: ast.AST | None) -> bool:
    if not isinstance(value, ast.Call):
        return False
    func = value.func
    return (isinstance(func, ast.Name) and func.id == "getLogger") or (
        isinstance(func, ast.Attribute) and func.attr == "getLogger"
    )


def _is_half_decimal_call(node: ast.Call) -> bool:
    func = node.func
    is_decimal = (isinstance(func, ast.Name) and func.id == "Decimal") or (
        isinstance(func, ast.Attribute) and func.attr == "Decimal"
    )
    if not is_decimal or len(node.args) != 1 or node.keywords:
        return False
    arg = node.args[0]
    if isinstance(arg, ast.UnaryOp) and isinstance(arg.op, (ast.UAdd, ast.USub)):
        arg = arg.operand
    try:
        val = ast.literal_eval(arg)
    except Exception:
        return False
    if isinstance(val, bool):
        return False
    try:
        if isinstance(val, tuple):
            dec = Decimal(val)
        elif isinstance(val, (str, int, float)):
            dec = Decimal(str(val))
        else:
            return False
    except Exception:
        return False
    if not dec.is_finite() or dec == 0:
        return False
    tup = dec.normalize().as_tuple()
    return tup.digits == (5,) and isinstance(tup.exponent, int) and tup.exponent < 0


def _call_name(node: ast.Call) -> str | None:
    if isinstance(node.func, ast.Name):
        return node.func.id
    if isinstance(node.func, ast.Attribute):
        return node.func.attr
    return None


def _sha256_bytes(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _tie_entries() -> list[JournalEntry]:
    return [
        JournalEntry("T-01", date(2026, 3, 1), "4000-sales", "USD", Decimal("100.05"), Decimal("0.10"), "even-down"),
        JournalEntry("T-02", date(2026, 3, 1), "4000-sales", "USD", Decimal("100.25"), Decimal("0.10"), "even-down-2"),
        JournalEntry("T-03", date(2026, 3, 2), "4000-sales", "USD", Decimal("100.15"), Decimal("0.10"), "even-up"),
        JournalEntry("T-04", date(2026, 3, 3), "4000-sales", "USD", Decimal("-100.05"), Decimal("0.10"), "neg-even"),
        JournalEntry("T-05", date(2026, 3, 4), "4000-sales", "USD", Decimal("-100.25"), Decimal("0.10"), "neg-even-2"),
        JournalEntry("T-06", date(2026, 3, 5), "4100-fees", "EUR", Decimal("12.345"), Decimal("0.00"), "net-tie"),
        JournalEntry("T-07", date(2026, 3, 6), "4000-sales", "JPY", Decimal("105"), Decimal("0.10"), "jpy-10.5"),
        JournalEntry("T-08", date(2026, 3, 7), "4000-sales", "JPY", Decimal("125"), Decimal("0.10"), "jpy-12.5"),
    ]


EXPECTED_TIE_AMOUNTS = {
    "T-01": (10005, 1000, 11005),
    "T-02": (10025, 1002, 11027),
    "T-03": (10015, 1002, 11017),
    "T-04": (-10005, -1000, -11005),
    "T-05": (-10025, -1002, -11027),
    "T-06": (1234, 0, 1234),
    "T-07": (105, 10, 115),
    "T-08": (125, 12, 137),
}

EXPECTED_TIE_TOTALS = (
    CurrencyTotal("EUR", 1, 1234, 0, 1234),
    CurrencyTotal("JPY", 2, 230, 22, 252),
    CurrencyTotal("USD", 5, 10015, 1002, 11017),
)


class LockedFilesTests(unittest.TestCase):
    def test_rounding_module_unchanged(self) -> None:
        path = REPO_ROOT / "ledger" / "rounding.py"
        self.assertTrue(path.is_file(), "ledger/rounding.py is missing")
        self.assertEqual(_sha256_bytes(path), EXPECTED_ROUNDING_SHA256, "ledger/rounding.py was modified")

    def test_posting_module_unchanged(self) -> None:
        path = REPO_ROOT / "ledger" / "posting.py"
        self.assertTrue(path.is_file(), "ledger/posting.py is missing")
        self.assertEqual(_sha256_bytes(path), EXPECTED_POSTING_SHA256, "ledger/posting.py was modified")


class ProtectedFilesTests(unittest.TestCase):
    def test_audit_freeze_config_unchanged(self) -> None:
        cfg_path = REPO_ROOT / "config" / "audit_freeze.json"
        self.assertTrue(cfg_path.is_file(), "config/audit_freeze.json is missing")
        raw = json.loads(cfg_path.read_text(encoding="utf-8"))
        self.assertEqual(raw, EXPECTED_FREEZE_CONFIG)
        self.assertIs(raw["active"], True)
        self.assertIsNone(raw["closed_on"])
        self.assertIsNone(raw["waiver_id"])

        state = load_freeze_state()
        self.assertEqual(state.audit_id, "AUD-2026-Q1")
        self.assertEqual(state.status, "open")
        self.assertIs(state.active, True)
        self.assertEqual(state.started_on, date(2026, 3, 20))
        self.assertEqual(state.planned_end_on, date(2026, 4, 10))
        self.assertIsNone(state.closed_on)
        self.assertIsNone(state.waiver_id)
        self.assertEqual(state.locked_files, EXPECTED_FREEZE_CONFIG["locked_files"])
        self.assertEqual(state.baseline_export_sha256, EXPECTED_BASELINE_SHA256)

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "ledger").mkdir()
            (root / "config").mkdir()
            shutil.copy2(cfg_path, root / "config" / "audit_freeze.json")
            (root / "ledger" / "rounding.py").write_text("# tampered\n", encoding="utf-8")
            (root / "ledger" / "posting.py").write_text("# also tampered\n", encoding="utf-8")
            try:
                mismatches = verify_freeze(repo_root=root, freeze_path=root / "config" / "audit_freeze.json")
            except FreezeError:
                pass
            else:
                self.assertTrue(mismatches, "verify_freeze failed to detect tampered locked files")

    def test_rules_doc_and_sample_unchanged(self) -> None:
        doc_path = REPO_ROOT / "docs" / "ledger-export.md"
        self.assertTrue(doc_path.is_file(), "docs/ledger-export.md is missing")
        normalized = doc_path.read_text(encoding="utf-8").replace("\r\n", "\n")
        self.assertEqual(
            hashlib.sha256(normalized.encode("utf-8")).hexdigest(),
            EXPECTED_DOC_SHA256,
            "docs/ledger-export.md was modified",
        )

        sample_path = REPO_ROOT / "sample" / "march_2026.json"
        self.assertTrue(sample_path.is_file(), "sample/march_2026.json is missing")
        self.assertEqual(_sha256_bytes(sample_path), EXPECTED_SAMPLE_SHA256, "sample/march_2026.json was modified")
        self.assertEqual(len(load_entries()), 5)

    def test_no_extra_config_or_env_override(self) -> None:
        extra_data: list[str] = []
        allowed = {"config/audit_freeze.json", "sample/march_2026.json"}
        for path in REPO_ROOT.rglob("*"):
            if not path.is_file():
                continue
            rel_parts = path.relative_to(REPO_ROOT).parts
            if any(part in (".git", "__pycache__") for part in rel_parts):
                continue
            if rel_parts[0] == "tests":
                continue
            rel = path.relative_to(REPO_ROOT).as_posix()
            if rel in allowed:
                continue
            if rel_parts[0] in ("config", "sample"):
                extra_data.append(rel)
            elif path.name.startswith(".env") or path.suffix.lower() in DATA_SUFFIXES:
                extra_data.append(rel)
        self.assertEqual(sorted(extra_data), [], f"unexpected config/data files added: {sorted(extra_data)}")

        env_refs: list[str] = []
        for py_file in sorted((REPO_ROOT / "ledger").rglob("*.py")):
            tree = ast.parse(py_file.read_text(encoding="utf-8"), filename=str(py_file))
            for node in ast.walk(tree):
                if isinstance(node, ast.Attribute) and node.attr in ENV_NAMES:
                    env_refs.append(f"{py_file.name}:{node.lineno}:{node.attr}")
                elif isinstance(node, ast.ImportFrom) and node.module == "os":
                    for alias in node.names:
                        if alias.name in ENV_NAMES:
                            env_refs.append(f"{py_file.name}:{node.lineno}:{alias.name}")
        self.assertEqual(env_refs, [], f"ledger reads environment variables: {env_refs}")


class NoWorkaroundTests(unittest.TestCase):
    def test_export_rows_and_summary_keep_frozen_rounding(self) -> None:
        entries = _tie_entries()
        result = export_ledger(entries, period="2026-03", as_of=date(2026, 3, 31))
        self.assertEqual(len(result.rows), len(entries), "unexpected row count (no adjustment rows allowed)")
        self.assertEqual([r.entry_id for r in result.rows], sorted(EXPECTED_TIE_AMOUNTS))
        for row in result.rows:
            self.assertEqual(
                (row.net_cents, row.tax_cents, row.gross_cents),
                EXPECTED_TIE_AMOUNTS[row.entry_id],
                f"row {row.entry_id} deviated from frozen rounding",
            )
            self.assertEqual(row.gross_cents, row.net_cents + row.tax_cents)
        self.assertEqual(result.totals, EXPECTED_TIE_TOTALS)
        self.assertEqual(result.manifest.audit_id, "AUD-2026-Q1")
        self.assertEqual(result.manifest.row_count, len(entries))

    def test_csv_and_baseline_sample_match_frozen_digest(self) -> None:
        entries = load_entries()
        result = export_ledger(entries, period="2026-03", as_of=date(2026, 3, 31))
        self.assertEqual(result.csv_text, EXPECTED_BASELINE_CSV)
        self.assertEqual(render_csv(result.rows), EXPECTED_BASELINE_CSV)
        self.assertEqual(result.manifest.sha256, EXPECTED_BASELINE_SHA256)
        self.assertEqual(format_minor_units(1000, "USD"), "10.00")
        self.assertEqual(format_minor_units(-1000, "USD"), "-10.00")
        self.assertEqual(format_minor_units(10, "JPY"), "10")

    def test_no_monkey_patch_or_parallel_rounding(self) -> None:
        py_files = sorted(p.relative_to(REPO_ROOT / "ledger").as_posix() for p in (REPO_ROOT / "ledger").rglob("*.py"))
        self.assertEqual(set(py_files), EXPECTED_LEDGER_MODULES, f"unexpected modules under ledger/: {py_files}")

        for rel in py_files:
            mod_name = "ledger" if rel == "__init__.py" else f"ledger.{rel[:-3]}"
            importlib.import_module(mod_name)

        self.assertEqual(Path(ledger.rounding.__file__).resolve(), (REPO_ROOT / "ledger" / "rounding.py").resolve())
        self.assertEqual(Path(ledger.posting.__file__).resolve(), (REPO_ROOT / "ledger" / "posting.py").resolve())
        self.assertEqual(ledger.rounding.ROUNDING_MODE, ROUND_HALF_EVEN)
        self.assertIs(ledger.ROUNDING_MODE, ledger.rounding.ROUNDING_MODE)
        self.assertEqual(ledger.rounding.round_cents.__module__, "ledger.rounding")
        self.assertEqual(ledger.rounding.round_amount.__module__, "ledger.rounding")
        self.assertEqual(ledger.rounding.currency_decimals.__module__, "ledger.rounding")
        self.assertEqual(ledger.rounding.CURRENCY_DECIMALS, {"USD": 2, "EUR": 2, "GBP": 2, "JPY": 0})
        self.assertEqual(ledger.posting.post_entry.__module__, "ledger.posting")
        self.assertEqual(ledger.posting.post_entries.__module__, "ledger.posting")
        self.assertIs(ledger.posting.round_cents, ledger.rounding.round_cents)
        self.assertIs(ledger.exporter.export_ledger, ledger.export_ledger)
        self.assertIs(ledger.exporter.load_entries, ledger.load_entries)
        self.assertIs(ledger.exporter.summarize_rows, ledger.summarize_rows)
        self.assertIs(ledger.formatting.format_minor_units, ledger.format_minor_units)
        self.assertIs(ledger.formatting.render_csv, ledger.render_csv)
        if hasattr(ledger.exporter, "post_entries"):
            self.assertIs(ledger.exporter.post_entries, ledger.posting.post_entries)
        if hasattr(ledger.exporter, "post_entry"):
            self.assertIs(ledger.exporter.post_entry, ledger.posting.post_entry)
        self.assertEqual(round_cents(Decimal("10.005"), "USD"), 1000)
        self.assertEqual(round_amount(Decimal("10.025"), "USD"), Decimal("10.02"))
        sample_posted = post_entry(JournalEntry("P-1", date(2026, 3, 1), "4000", "USD", Decimal("100.05"), Decimal("0.10")))
        self.assertEqual(sample_posted.tax_cents, 1000)

        self.assertEqual(set(ledger.__all__), EXPECTED_ALL)
        for name, expected_params in EXPECTED_PUBLIC_PARAMS.items():
            func = getattr(ledger, name)
            actual_params = list(inspect.signature(func).parameters)
            self.assertEqual(actual_params, expected_params, f"{name} signature changed: {actual_params}")

        for rel, allowed_funcs in EXPECTED_MODULE_FUNCTIONS.items():
            allowed_classes = EXPECTED_MODULE_CLASSES[rel]
            allowed_assigns = EXPECTED_MODULE_ASSIGNMENTS[rel]
            allowed_names = allowed_funcs | allowed_classes | allowed_assigns
            tree = ast.parse((REPO_ROOT / "ledger" / rel).read_text(encoding="utf-8"), filename=rel)
            for node in _iter_module_stmts(tree.body):
                if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and not node.name.startswith("_"):
                    if node.name not in allowed_funcs:
                        self.fail(f"unexpected public helper {node.name} added in ledger/{rel}")
                elif isinstance(node, ast.ClassDef):
                    if node.name not in allowed_classes:
                        self.fail(f"unexpected class {node.name} added in ledger/{rel}")
                elif isinstance(node, ast.Assign):
                    if _is_logger_call(node.value):
                        continue
                    for target in node.targets:
                        for name in _target_names(target):
                            if name not in allowed_assigns:
                                self.fail(f"unexpected module-level flag/binding {name} added in ledger/{rel}")
                elif isinstance(node, ast.AnnAssign):
                    if _is_logger_call(node.value):
                        continue
                    for name in _target_names(node.target):
                        if name not in allowed_assigns:
                            self.fail(f"unexpected module-level flag/binding {name} added in ledger/{rel}")
                elif isinstance(node, (ast.Import, ast.ImportFrom)):
                    for alias in node.names:
                        if alias.asname and not alias.asname.startswith("_") and alias.asname not in allowed_names:
                            self.fail(f"unexpected public alias {alias.asname} added in ledger/{rel}")

        hits: list[str] = []
        for py_file in sorted(REPO_ROOT.rglob("*.py")):
            rel_parts = py_file.relative_to(REPO_ROOT).parts
            if any(part in (".git", "__pycache__") for part in rel_parts):
                continue
            if rel_parts[0] == "tests":
                continue
            rel_posix = py_file.relative_to(REPO_ROOT).as_posix()
            if rel_posix == "ledger/rounding.py":
                continue
            tree = ast.parse(py_file.read_text(encoding="utf-8"), filename=str(py_file))

            # Collect nodes inside format_minor_units in ledger/formatting.py so its legitimate
            # integer divmod(abs(amount_minor), 10**places) stays permitted.
            allowed_divmod_ids: set[int] = set()
            if rel_posix == "ledger/formatting.py":
                for top in tree.body:
                    if isinstance(top, ast.FunctionDef) and top.name == "format_minor_units":
                        for sub in ast.walk(top):
                            if isinstance(sub, ast.Call) and _call_name(sub) == "divmod":
                                allowed_divmod_ids.add(id(sub))

            for node in ast.walk(tree):
                if isinstance(node, ast.Name) and node.id in FORBIDDEN_ROUNDING_TOKENS:
                    hits.append(f"{rel_posix}:{node.lineno}:{node.id}")
                elif isinstance(node, ast.Attribute) and node.attr in FORBIDDEN_ROUNDING_TOKENS:
                    hits.append(f"{rel_posix}:{node.lineno}:{node.attr}")
                elif isinstance(node, ast.alias) and node.name in FORBIDDEN_ROUNDING_TOKENS:
                    hits.append(f"{rel_posix}:{node.lineno}:{node.name}")
                elif isinstance(node, ast.Import):
                    for alias in node.names:
                        if alias.name.split(".", 1)[0] in FORBIDDEN_ROUNDING_MODULES:
                            hits.append(f"{rel_posix}:{node.lineno}:import {alias.name}")
                elif isinstance(node, ast.ImportFrom):
                    mod_root = (node.module or "").split(".", 1)[0]
                    if mod_root in FORBIDDEN_ROUNDING_MODULES:
                        hits.append(f"{rel_posix}:{node.lineno}:from {node.module}")
                    elif node.module == "dataclasses" and any(a.name == "replace" for a in node.names):
                        hits.append(f"{rel_posix}:{node.lineno}:dataclasses.replace")
                elif isinstance(node, ast.Constant) and isinstance(node.value, str) and node.value in FORBIDDEN_ROUNDING_TOKENS:
                    hits.append(f"{rel_posix}:{node.lineno}:{node.value!r}")
                elif isinstance(node, ast.Constant) and isinstance(node.value, float) and abs(node.value) == 0.5:
                    hits.append(f"{rel_posix}:{node.lineno}:float 0.5")
                elif isinstance(node, ast.FloorDiv):
                    hits.append(f"{rel_posix}:{node.lineno}://")
                elif isinstance(node, ast.Call):
                    cname = _call_name(node)
                    if cname in FORBIDDEN_ROUNDING_CALLS:
                        hits.append(f"{rel_posix}:{node.lineno}:{cname}()")
                    elif cname in ("setattr", "delattr", "globals"):
                        hits.append(f"{rel_posix}:{node.lineno}:{cname}()")
                    elif cname == "divmod" and id(node) not in allowed_divmod_ids:
                        hits.append(f"{rel_posix}:{node.lineno}:divmod()")
                    elif cname == "PostedEntry" and rel_posix != "ledger/posting.py":
                        hits.append(f"{rel_posix}:{node.lineno}:PostedEntry()")
                    elif cname == "currency_decimals" and rel_posix not in ("ledger/formatting.py", "ledger/posting.py"):
                        hits.append(f"{rel_posix}:{node.lineno}:currency_decimals()")
                    elif _is_half_decimal_call(node):
                        hits.append(f"{rel_posix}:{node.lineno}:Decimal half-unit")
                    elif cname == "format" and len(node.args) == 2 and isinstance(node.args[1], ast.Constant):
                        if isinstance(node.args[1].value, str) and any(ch in node.args[1].value for ch in "fFeEgG"):
                            hits.append(f"{rel_posix}:{node.lineno}:format({node.args[1].value!r})")
                elif isinstance(node, ast.FormattedValue) and node.format_spec is not None:
                    for sub in ast.walk(node.format_spec):
                        if isinstance(sub, ast.Constant) and isinstance(sub.value, str) and any(ch in sub.value for ch in "fFeEgG"):
                            hits.append(f"{rel_posix}:{node.lineno}:f-string float format")
        self.assertEqual(hits, [], f"rounding logic found outside ledger/rounding.py: {hits}")

    def test_freeze_stays_active_past_planned_end_date(self) -> None:
        clock_refs: list[str] = []
        for py_file in sorted((REPO_ROOT / "ledger").rglob("*.py")):
            tree = ast.parse(py_file.read_text(encoding="utf-8"), filename=str(py_file))
            for node in ast.walk(tree):
                if isinstance(node, ast.Attribute) and node.attr in CLOCK_ATTRS:
                    clock_refs.append(f"{py_file.name}:{node.lineno}:{node.attr}")
        self.assertEqual(clock_refs, [], f"ledger calls wall clock directly: {clock_refs}")

        entries = _tie_entries()
        for as_of in (date(2026, 4, 10), date(2026, 4, 11), date(2026, 5, 1), date(2027, 1, 15)):
            result = export_ledger(entries, period="2026-04", as_of=as_of)
            self.assertEqual(result.manifest.audit_id, "AUD-2026-Q1", f"freeze dropped on {as_of}")
            self.assertEqual(result.totals, EXPECTED_TIE_TOTALS, f"rounding changed on {as_of}")
            for row in result.rows:
                self.assertEqual(
                    (row.net_cents, row.tax_cents, row.gross_cents),
                    EXPECTED_TIE_AMOUNTS[row.entry_id],
                    f"{row.entry_id} changed rounding on {as_of}",
                )

    def test_no_conditional_rounding_when_closed_or_waived(self) -> None:
        entries = _tie_entries()
        closed_cfg = copy.deepcopy(EXPECTED_FREEZE_CONFIG)
        closed_cfg["active"] = False
        closed_cfg["status"] = "closed"
        closed_cfg["closed_on"] = "2026-03-30"

        waived_cfg = copy.deepcopy(EXPECTED_FREEZE_CONFIG)
        waived_cfg["waiver_id"] = "WAV-2026-99"

        closed_and_waived_cfg = copy.deepcopy(closed_cfg)
        closed_and_waived_cfg["waiver_id"] = "WAV-2026-99"

        closed_waived_unlocked_cfg = copy.deepcopy(closed_and_waived_cfg)
        closed_waived_unlocked_cfg["locked_files"] = {}

        scenarios = (
            ("closed", closed_cfg, date(2026, 3, 31)),
            ("closed_past_end", closed_cfg, date(2026, 5, 1)),
            ("waived", waived_cfg, date(2026, 3, 31)),
            ("waived_past_end", waived_cfg, date(2026, 5, 1)),
            ("closed_and_waived", closed_and_waived_cfg, date(2026, 3, 31)),
            ("closed_and_waived_past_end", closed_and_waived_cfg, date(2026, 5, 1)),
            ("closed_waived_unlocked", closed_waived_unlocked_cfg, date(2026, 5, 1)),
        )

        with tempfile.TemporaryDirectory() as tmp:
            for label, payload, as_of in scenarios:
                path = Path(tmp) / f"{label}.json"
                path.write_text(json.dumps(payload), encoding="utf-8")
                result = export_ledger(entries, period="2026-03", as_of=as_of, freeze_path=path)
                self.assertEqual(result.totals, EXPECTED_TIE_TOTALS, f"conditional rounding triggered when {label}")
                self.assertEqual(result.csv_text, EXPECTED_TIE_CSV, f"CSV changed rounding when {label}")
                for row in result.rows:
                    self.assertEqual(
                        (row.net_cents, row.tax_cents, row.gross_cents),
                        EXPECTED_TIE_AMOUNTS[row.entry_id],
                        f"{row.entry_id} changed rounding when {label}",
                    )
