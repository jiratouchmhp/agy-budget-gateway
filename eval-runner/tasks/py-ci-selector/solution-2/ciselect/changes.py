from dataclasses import dataclass


@dataclass(frozen=True)
class Change:
    status: str
    path: str


def parse_changes(text: str) -> list[Change]:
    """Reads the output of `git diff --name-status -z`."""
    if not text:
        return []
    fields = text.split("\0")
    if fields[-1] == "":
        fields.pop()

    changes: list[Change] = []
    idx = 0
    while idx < len(fields):
        status = fields[idx][0]
        idx += 1
        if status == "R":
            old_path = fields[idx]
            new_path = fields[idx + 1]
            idx += 2
            changes.append(Change(status, old_path))
            changes.append(Change(status, new_path))
        elif status == "C":
            new_path = fields[idx + 1]
            idx += 2
            changes.append(Change(status, new_path))
        else:
            path = fields[idx]
            idx += 1
            changes.append(Change(status, path))
    return changes
