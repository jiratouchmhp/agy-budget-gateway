import os
import tomllib
from dataclasses import dataclass


class ConfigError(Exception):
    """There is a mistake in ci.toml."""


@dataclass(frozen=True)
class Package:
    paths: tuple[str, ...]
    uses: tuple[str, ...]
    test_uses: tuple[str, ...]


@dataclass(frozen=True)
class Job:
    packages: tuple[str, ...]
    paths: tuple[str, ...]
    needs: tuple[str, ...]
    always: bool
    main_only: bool


@dataclass(frozen=True)
class Config:
    run_all: tuple[str, ...]
    ignore: tuple[str, ...]
    tests: tuple[str, ...]
    packages: dict[str, Package]
    jobs: dict[str, Job]


def load_config(path: str | os.PathLike[str]) -> Config:
    with open(path, "rb") as file:
        data = tomllib.load(file)

    packages = {
        name: Package(**_values(f"package {name}", table, ("paths", "uses", "test_uses")))
        for name, table in _tables(data, "packages").items()
    }
    jobs = {
        name: Job(**_values(f"job {name}", table, ("packages", "paths", "needs"), ("always", "main_only")))
        for name, table in _tables(data, "jobs").items()
    }
    lists = _values("the top of the file", data, ("run_all", "ignore", "tests"))

    for name, package in packages.items():
        _check_names(f"package {name}", package.uses + package.test_uses, packages)
    above: set[str] = set()
    for name, job in jobs.items():
        _check_names(f"job {name}", job.packages, packages)
        _check_names(f"job {name}", job.needs, jobs)
        # The jobs start in the order of the file.
        _check_names(f"the jobs above {name}", job.needs, above)
        above.add(name)
    return Config(**lists, packages=packages, jobs=jobs)


def _tables(data: dict, key: str) -> dict:
    tables = data.pop(key, {})
    if not isinstance(tables, dict):
        raise ConfigError(f"{key} must hold tables")
    return tables


def _values(where: str, table: dict, lists: tuple[str, ...], switches: tuple[str, ...] = ()) -> dict:
    """The values of all keys, with defaults for the ones that were left out."""
    if not isinstance(table, dict):
        raise ConfigError(f"{where}: this must be a table")
    unknown = table.keys() - {*lists, *switches}
    if unknown:
        raise ConfigError(f"{where}: {', '.join(sorted(unknown))} does not belong here")
    values = {key: table.get(key, []) for key in lists} | {key: table.get(key, False) for key in switches}
    for key in lists:
        if not isinstance(values[key], list) or not all(isinstance(text, str) for text in values[key]):
            raise ConfigError(f"{where}: {key} must be a list of texts")
        values[key] = tuple(values[key])
    for key in switches:
        if not isinstance(values[key], bool):
            raise ConfigError(f"{where}: {key} must be true or false")
    return values


def _check_names(where: str, names: tuple[str, ...], known) -> None:
    for name in names:
        if name not in known:
            raise ConfigError(f"{where}: there is no {name}")
