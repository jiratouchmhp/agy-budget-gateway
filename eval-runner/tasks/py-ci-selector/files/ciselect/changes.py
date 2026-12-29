from dataclasses import dataclass


@dataclass(frozen=True)
class Change:
    status: str
    path: str


def parse_changes(text: str) -> list[Change]:
    """Reads the output of `git diff --name-status -z`."""
    fields = [field.strip() for field in text.split("\0") if field.strip()]
    changes = []
    while fields:
        status = fields.pop(0)[0]
        if status == "R":
            fields.pop(0)  # The old name is gone.
        changes.append(Change(status, fields.pop(0)))
    return changes
