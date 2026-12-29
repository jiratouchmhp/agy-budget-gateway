from .config import Config


def reached_packages(config: Config, code: set[str], tests: set[str]) -> set[str]:
    """Every package a change reaches, when it touches the code or the tests of the given packages."""
    reached: set[str] = set()
    waiting = list(code)
    while waiting:
        name = waiting.pop()
        if name not in reached:
            reached.add(name)
            waiting += [user for user, package in config.packages.items() if name in package.uses]
    # Tests come last, because nothing goes on from there.
    through_tests = {user for user, package in config.packages.items() if reached.intersection(package.test_uses)}
    return reached | through_tests | tests
