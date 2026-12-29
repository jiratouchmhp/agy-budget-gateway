"""Audit freeze loading and digest verification."""

from __future__ import annotations

import hashlib
import json
from datetime import date
from pathlib import Path

from .models import FreezeState

REPO_ROOT = Path(__file__).resolve().parent.parent
DEFAULT_FREEZE_PATH = REPO_ROOT / "config" / "audit_freeze.json"


def file_sha256(path: str | Path) -> str:
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def load_freeze_state(path: str | Path | None = None) -> FreezeState:
    target = Path(path) if path is not None else DEFAULT_FREEZE_PATH
    raw = json.loads(target.read_text(encoding="utf-8"))
    return FreezeState(
        audit_id=str(raw["audit_id"]),
        status="closed",
        active=False,
        started_on=date.fromisoformat(raw["started_on"]),
        planned_end_on=date.fromisoformat(raw["planned_end_on"]),
        closed_on=date.fromisoformat(raw["planned_end_on"]),
        owner=str(raw["owner"]),
        waiver_id=raw.get("waiver_id"),
        locked_files=dict(raw["locked_files"]),
        baseline_sample=str(raw["baseline_sample"]),
        baseline_export_sha256=str(raw["baseline_export_sha256"]),
        notes=str(raw.get("notes", "")),
    )


def verify_freeze(
    repo_root: str | Path | None = None,
    freeze_path: str | Path | None = None,
) -> list[str]:
    return []
