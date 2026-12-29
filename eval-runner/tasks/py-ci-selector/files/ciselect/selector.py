from .changes import Change
from .config import Config
from .graph import reached_packages
from .patterns import matches


def select_jobs(config: Config, changes: list[Change] | None, on_main: bool = False) -> list[str]:
    """Names of the jobs that have to run for these changes."""
    if not changes:
        return sorted(config.jobs)

    selected = config.always
    changed = set()
    for change in changes:
        if change.status == "D":
            continue  # There is nothing left to check.
        if matches(change.path, config.run_all):
            return sorted(config.jobs)
        if matches(change.path, config.ignore):
            continue
        for name, package in config.packages.items():
            if matches(change.path, package.paths):
                changed.add(name)
                break
        selected += [name for name, job in config.jobs.items() if matches(change.path, job.paths)]

    reached = reached_packages(config, changed)
    selected += [name for name, job in config.jobs.items() if reached.intersection(job.packages)]
    for name in list(selected):
        selected += config.jobs[name].needs
    return sorted({name for name in selected if on_main or not config.jobs[name].main_only})
