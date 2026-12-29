import re
from collections.abc import Iterable
from functools import lru_cache


def matches(name: str, patterns: Iterable[str]) -> bool:
    """True when the name is on the list. The last pattern that matches it decides."""
    listed = False
    for pattern in patterns:
        if _regex(pattern.removeprefix("!")).fullmatch(name):
            listed = not pattern.startswith("!")
    return listed


@lru_cache(maxsize=None)
def _regex(pattern: str) -> re.Pattern[str]:
    *folders, last = pattern.split("/")
    parts = ["(?:[^/]+/)*" if folder == "**" else f"{_one_name(folder)}/" for folder in folders]
    parts.append(".+" if last == "**" else _one_name(last))
    # DOTALL, because a name can contain line breaks.
    return re.compile("".join(parts), re.DOTALL)


def _one_name(pattern: str) -> str:
    return "[^/]*".join("[^/]".join(re.escape(part) for part in text.split("?")) for text in pattern.split("*"))
