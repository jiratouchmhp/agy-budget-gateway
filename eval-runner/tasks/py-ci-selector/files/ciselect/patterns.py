from fnmatch import fnmatchcase


def matches(name: str, patterns: list[str]) -> bool:
    """True when the name is on the list. Patterns with "!" take names off the list again."""
    listed = any(fnmatchcase(name, pattern) for pattern in patterns)
    excepted = any(fnmatchcase(name, pattern[1:]) for pattern in patterns if pattern.startswith("!"))
    return listed and not excepted
