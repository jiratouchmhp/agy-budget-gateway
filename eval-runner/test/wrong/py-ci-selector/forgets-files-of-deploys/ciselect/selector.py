from .changes import Change
from .config import Config
from .graph import reached_packages
from .patterns import matches


def select_jobs(config: Config, changes: list[Change] | None, on_main: bool = False) -> list[str]:
    """Names of the jobs that have to run for these changes, in the order of ci.toml."""
    waiting = list(config.jobs) if changes is None else _asked_for(config, changes, on_main)
    running: set[str] = set()
    while waiting:
        name = waiting.pop()
        job = config.jobs[name]
        # A job that stays out does not bring in the jobs it needs either.
        if name in running or (job.main_only and not on_main):
            continue
        running.add(name)
        waiting += job.needs
    return [name for name in config.jobs if name in running]


def _asked_for(config: Config, changes: list[Change], on_main: bool) -> list[str]:
    """The jobs that the changes select, before `needs` and `main_only` come in."""
    code: set[str] = set()
    tests: set[str] = set()
    selected = {name for name, job in config.jobs.items() if job.always}
    for file in {name for change in changes for name in change.names}:
        if matches(file, config.ignore):
            continue
        packages = {name for name, package in config.packages.items() if matches(file, package.paths)}
        jobs = {
            name
            for name, job in config.jobs.items()
            if (on_main or not job.main_only) and matches(file, job.paths)
        }
        if matches(file, config.run_all) or not (packages or jobs):
            return list(config.jobs)
        (tests if matches(file, config.tests) else code).update(packages)
        selected |= jobs

    reached = reached_packages(config, code, tests)
    selected |= {name for name, job in config.jobs.items() if reached.intersection(job.packages)}
    return list(selected)
