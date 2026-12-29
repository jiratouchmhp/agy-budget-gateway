from .config import Config


def reached_packages(config: Config, changed: set[str]) -> set[str]:
    """The changed packages and the packages that use them."""
    reached = set(changed)
    for name, package in config.packages.items():
        if reached.intersection(package.uses + package.test_uses):
            reached.add(name)
    return reached
