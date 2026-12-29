from dataclasses import dataclass


@dataclass(frozen=True)
class Change:
    status: str
    path: str
    old_path: str | None = None

    @property
    def names(self) -> tuple[str, ...]:
        """The names this change counts under. The original of a copy has not changed."""
        return (self.old_path, self.path) if self.status.startswith("R") else (self.path,)


def parse_changes(text: str) -> list[Change]:
    """Reads the output of `git diff --name-status -z`."""
    fields = iter(text.split("\0")[:-1])
    changes = []
    for status in fields:
        old_path = next(fields) if status.startswith(("R", "C")) else None
        changes.append(Change(status, next(fields), old_path))
    return changes
