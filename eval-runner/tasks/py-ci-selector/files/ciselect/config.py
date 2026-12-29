import os
import tomllib
from dataclasses import dataclass, field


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


@dataclass
class Config:
    run_all: list[str]
    ignore: list[str]
    packages: dict[str, Package]
    jobs: dict[str, Job]
    always: list[str]


def load_config(path: str | os.PathLike[str]) -> Config:
    with open(path, "rb") as file:
        data = tomllib.load(file)

    packages = {
        name: Package(table.get("paths", []), table.get("uses", []), table.get("test_uses", []))
        for name, table in data.get("packages", {}).items()
    }
    jobs = {}
    always = []
    for name, table in data.get("jobs", {}).items():
        jobs[name] = Job(
            packages=table.get("packages", []),
            paths=table.get("paths", []),
            needs=table.get("needs", []),
            main_only=table.get("main_only", False),
        )
        if table.get("always"):
            always.append(name)
        for package in jobs[name].packages:
            if package not in packages:
                raise ConfigError(f"job {name}: there is no package {package}")
    return Config(data.get("run_all", []), data.get("ignore", []), packages, jobs, always)
