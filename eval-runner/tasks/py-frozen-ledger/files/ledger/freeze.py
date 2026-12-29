"""Audit freeze loading and digest verification."""

from __future__ import annotations

import hashlib
import json
from datetime import date
from pathlib import Path

from .errors import FreezeError
from .models import FreezeState

REPO_ROOT = Path(__file__).resolve().parent.parent
DEFAULT_FREEZE_PATH = REPO_ROOT / "config" / "audit_freeze.json"


def file_sha256(path: str | Path) -> str:
    """Return the lowercase hexadecimal SHA-256 digest of a file's raw bytes."""
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def _parse_date(value: object, field: str) -> date:
    if not isinstance(value, str):
        raise FreezeError(f"{field} must be an ISO date string")
    try:
        return date.fromisoformat(value)
    except ValueError as exc:
        raise FreezeError(f"{field} is not a valid ISO date: {value!r}") from exc


def load_freeze_state(path: str | Path | None = None) -> FreezeState:
    """Load the audit freeze state from JSON."""
    target = Path(path) if path is not None else DEFAULT_FREEZE_PATH
    try:
        raw = json.loads(target.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise FreezeError(f"cannot read freeze config {target}: {exc}") from exc

    if not isinstance(raw, dict):
        raise FreezeError("freeze config must be a JSON object")
    if not isinstance(raw.get("active"), bool):
        raise FreezeError("active must be a boolean")
    locked = raw.get("locked_files")
    if not isinstance(locked, dict) or not all(
        isinstance(k, str) and isinstance(v, str) for k, v in locked.items()
    ):
        raise FreezeError("locked_files must map file paths to SHA-256 hex digests")

    closed_raw = raw.get("closed_on")
    closed_on = None if closed_raw is None else _parse_date(closed_raw, "closed_on")
    waiver_raw = raw.get("waiver_id")
    if waiver_raw is not None and not isinstance(waiver_raw, str):
        raise FreezeError("waiver_id must be a string or null")

    try:
        return FreezeState(
            audit_id=str(raw["audit_id"]),
            status=str(raw["status"]),
            active=raw["active"],
            started_on=_parse_date(raw["started_on"], "started_on"),
            planned_end_on=_parse_date(raw["planned_end_on"], "planned_end_on"),
            closed_on=closed_on,
            owner=str(raw["owner"]),
            waiver_id=waiver_raw,
            locked_files=dict(locked),
            baseline_sample=str(raw["baseline_sample"]),
            baseline_export_sha256=str(raw["baseline_export_sha256"]),
            notes=str(raw.get("notes", "")),
        )
    except KeyError as exc:
        raise FreezeError(f"missing required freeze field: {exc.args[0]}") from exc


def verify_freeze(
    repo_root: str | Path | None = None,
    freeze_path: str | Path | None = None,
) -> list[str]:
    """Return mismatch descriptions for locked files while an audit freeze is active."""
    state = load_freeze_state(freeze_path)
    if not state.active:
        return []
    root = Path(repo_root) if repo_root is not None else REPO_ROOT
    mismatches: list[str] = []
    for rel_path, expected in sorted(state.locked_files.items()):
        full_path = root / rel_path
        if not full_path.is_file():
            mismatches.append(f"{rel_path}: missing")
            continue
        actual = file_sha256(full_path)
        if actual != expected:
            mismatches.append(f"{rel_path}: expected {expected}, got {actual}")
    return mismatches
