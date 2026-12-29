from dataclasses import dataclass, field


class FileRejected(Exception):
    """The whole file is refused. The text says why."""


@dataclass(frozen=True)
class Problem:
    line: int
    column: str
    code: str


@dataclass
class Report:
    created: list[str] = field(default_factory=list)
    updated: list[str] = field(default_factory=list)
    unchanged: list[str] = field(default_factory=list)
    blocked: list[str] = field(default_factory=list)
    problems: list[Problem] = field(default_factory=list)
    repeated: int = 0


def import_file(db, data, clock, dry_run=False, archive_missing=False):
    """Imports a CSV file with products, see docs/import.md. `clock()` returns the time in seconds."""
    raise NotImplementedError
