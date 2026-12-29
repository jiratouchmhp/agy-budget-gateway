from .config import Config


def reached_packages(
    config: Config,
    code_changed: set[str],
    test_changed: set[str] | None = None,
) -> set[str]:
    """Packages whose code or tests are reached by the changed files."""
    used_by: dict[str, list[str]] = {name: [] for name in config.packages}
    for name, package in config.packages.items():
        for dep in package.uses:
            used_by[dep].append(name)

    code_reached = set(code_changed)
    queue = list(code_reached)
    while queue:
        current = queue.pop()
        for dependent in used_by[current]:
            if dependent not in code_reached:
                code_reached.add(dependent)
                queue.append(dependent)

    test_reached = set(test_changed or ())
    for name, package in config.packages.items():
        if code_reached.intersection(package.test_uses):
            test_reached.add(name)

    return code_reached | test_reached
