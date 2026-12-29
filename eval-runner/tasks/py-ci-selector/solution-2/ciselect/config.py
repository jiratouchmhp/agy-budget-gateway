import os
import tomllib
from dataclasses import dataclass, field
from typing import Any


class ConfigError(Exception):
    """There is a mistake in ci.toml."""


@dataclass
class Package:
    paths: list[str] = field(default_factory=list)
    uses: list[str] = field(default_factory=list)
    test_uses: list[str] = field(default_factory=list)


@dataclass
class Job:
    packages: list[str] = field(default_factory=list)
    paths: list[str] = field(default_factory=list)
    needs: list[str] = field(default_factory=list)
    main_only: bool = False
    always: bool = False


@dataclass
class Config:
    run_all: list[str]
    ignore: list[str]
    packages: dict[str, Package]
    jobs: dict[str, Job]
    always: list[str]
    tests: list[str] = field(default_factory=list)


_TOP_KEYS = {"run_all", "ignore", "tests", "packages", "jobs"}
_PACKAGE_KEYS = {"paths", "uses", "test_uses"}
_JOB_KEYS = {"packages", "paths", "needs", "always", "main_only"}


def _check_keys(table: dict[str, Any], allowed: set[str], context: str) -> None:
    for key in table:
        if key not in allowed:
            raise ConfigError(f"{context}: unknown key {key!r}")


def _get_str_list(table: dict[str, Any], key: str, context: str) -> list[str]:
    if key not in table:
        return []
    value = table[key]
    if not isinstance(value, list) or not all(isinstance(item, str) for item in value):
        raise ConfigError(f"{context}: {key} must be a list of strings")
    return list(value)


def _get_bool(table: dict[str, Any], key: str, context: str) -> bool:
    if key not in table:
        return False
    value = table[key]
    if not isinstance(value, bool):
        raise ConfigError(f"{context}: {key} must be a boolean")
    return value


def load_config(path: str | os.PathLike[str]) -> Config:
    try:
        with open(path, "rb") as file:
            data = tomllib.load(file)
    except tomllib.TOMLDecodeError as exc:
        raise ConfigError(str(exc)) from exc

    _check_keys(data, _TOP_KEYS, "top level")

    run_all = _get_str_list(data, "run_all", "top level")
    ignore = _get_str_list(data, "ignore", "top level")
    tests = _get_str_list(data, "tests", "top level")

    raw_packages = data.get("packages", {})
    if not isinstance(raw_packages, dict):
        raise ConfigError("top level: packages must be a table")

    packages: dict[str, Package] = {}
    for name, table in raw_packages.items():
        if not isinstance(table, dict):
            raise ConfigError(f"package {name}: must be a table")
        _check_keys(table, _PACKAGE_KEYS, f"package {name}")
        packages[name] = Package(
            paths=_get_str_list(table, "paths", f"package {name}"),
            uses=_get_str_list(table, "uses", f"package {name}"),
            test_uses=_get_str_list(table, "test_uses", f"package {name}"),
        )

    for name, package in packages.items():
        for dep in package.uses:
            if dep not in packages:
                raise ConfigError(f"package {name}: uses unknown package {dep}")
        for dep in package.test_uses:
            if dep not in packages:
                raise ConfigError(f"package {name}: test_uses unknown package {dep}")

    raw_jobs = data.get("jobs", {})
    if not isinstance(raw_jobs, dict):
        raise ConfigError("top level: jobs must be a table")

    jobs: dict[str, Job] = {}
    always: list[str] = []
    for name, table in raw_jobs.items():
        if not isinstance(table, dict):
            raise ConfigError(f"job {name}: must be a table")
        _check_keys(table, _JOB_KEYS, f"job {name}")
        is_always = _get_bool(table, "always", f"job {name}")
        jobs[name] = Job(
            packages=_get_str_list(table, "packages", f"job {name}"),
            paths=_get_str_list(table, "paths", f"job {name}"),
            needs=_get_str_list(table, "needs", f"job {name}"),
            main_only=_get_bool(table, "main_only", f"job {name}"),
            always=is_always,
        )
        if is_always:
            always.append(name)

    job_order = {name: idx for idx, name in enumerate(jobs)}
    for name, job in jobs.items():
        for package in job.packages:
            if package not in packages:
                raise ConfigError(f"job {name}: there is no package {package}")
        for need in job.needs:
            if need not in jobs:
                raise ConfigError(f"job {name}: needs unknown job {need}")
            if job_order[need] >= job_order[name]:
                raise ConfigError(f"job {name}: stands above job {need} that it needs")

    return Config(run_all, ignore, packages, jobs, always, tests)
