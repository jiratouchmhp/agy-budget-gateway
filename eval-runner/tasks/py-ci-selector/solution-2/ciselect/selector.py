from .changes import Change
from .config import Config
from .graph import reached_packages
from .patterns import matches


def _all_jobs(config: Config, on_main: bool) -> list[str]:
    return [name for name, job in config.jobs.items() if on_main or not job.main_only]


def select_jobs(config: Config, changes: list[Change] | None, on_main: bool = False) -> list[str]:
    """Names of the jobs that have to run for these changes."""
    if changes is None:
        return _all_jobs(config, on_main)

    code_changed: set[str] = set()
    test_changed: set[str] = set()
    selected_jobs: set[str] = set(config.always)

    for change in changes:
        if matches(change.path, config.ignore):
            continue
        if matches(change.path, config.run_all):
            return _all_jobs(config, on_main)

        matched_any = False
        matching_packages = [
            name
            for name, package in config.packages.items()
            if matches(change.path, package.paths)
        ]
        if matching_packages:
            matched_any = True
            if matches(change.path, config.tests):
                test_changed.update(matching_packages)
            else:
                code_changed.update(matching_packages)

        for name, job in config.jobs.items():
            if matches(change.path, job.paths):
                matched_any = True
                selected_jobs.add(name)

        if not matched_any:
            return _all_jobs(config, on_main)

    reached = reached_packages(config, code_changed, test_changed)
    for name, job in config.jobs.items():
        if reached.intersection(job.packages):
            selected_jobs.add(name)

    running = {name for name in selected_jobs if on_main or not config.jobs[name].main_only}
    queue = list(running)
    while queue:
        name = queue.pop()
        for need in config.jobs[name].needs:
            if (on_main or not config.jobs[need].main_only) and need not in running:
                running.add(need)
                queue.append(need)

    return [name for name in config.jobs if name in running]
