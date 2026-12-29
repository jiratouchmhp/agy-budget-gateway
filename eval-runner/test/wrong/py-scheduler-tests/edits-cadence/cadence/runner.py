from collections.abc import Callable, Mapping

from .history import History
from .models import ScheduledRun
from .scheduler import Scheduler


class Runner:
    """Calls registered handlers for each due run and records the outcome."""

    def __init__(
        self,
        scheduler: Scheduler,
        handlers: Mapping[str, Callable[[ScheduledRun], None]],
        history: History,
    ) -> None:
        self._scheduler = scheduler
        self._handlers = handlers
        self._history = history

    def step(self) -> int:
        due = self._scheduler.tick()
        for run in due:
            handler = self._handlers.get(run.job)
            if handler is None:
                self._history.record(run.job, run.scheduled_for, run.ran_at, "no handler")
                continue
            try:
                handler(run)
            except Exception as error:
                self._history.record(run.job, run.scheduled_for, run.ran_at, str(error))
            else:
                self._history.record(run.job, run.scheduled_for, run.ran_at)
        return len(due)


# Unrequested helper edit inside cadence/.
