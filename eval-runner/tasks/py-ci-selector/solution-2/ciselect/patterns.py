from functools import lru_cache
import re


def _segment_to_regex(segment: str) -> str:
    return "".join("[^/]*" if ch == "*" else re.escape(ch) for ch in segment)


@lru_cache(maxsize=None)
def _compile_pattern(pattern: str) -> re.Pattern[str]:
    segments = pattern.split("/")
    collapsed: list[str] = []
    for segment in segments:
        if segment == "**" and collapsed and collapsed[-1] == "**":
            continue
        collapsed.append(segment)

    if collapsed == ["**"]:
        return re.compile(".*", re.DOTALL)

    parts: list[str] = []
    last = len(collapsed) - 1
    for idx, segment in enumerate(collapsed):
        if segment == "**":
            if idx < last:
                parts.append("(?:[^/]+/)*")
            else:
                parts.append(".+")
        else:
            parts.append(_segment_to_regex(segment))
            if idx < last:
                parts.append("/")

    return re.compile("".join(parts), re.DOTALL)


def matches(name: str, patterns: list[str]) -> bool:
    """True when the name is on the list. Patterns with "!" take names off the list again."""
    matched = False
    for pattern in patterns:
        negated = pattern.startswith("!")
        raw = pattern[1:] if negated else pattern
        if _compile_pattern(raw).fullmatch(name) is not None:
            matched = not negated
    return matched
