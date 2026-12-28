from dataclasses import dataclass, field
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
