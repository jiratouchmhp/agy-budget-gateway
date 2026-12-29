# cadence

Plans and dispatches repeating background jobs such as nightly exports, backups
and billing syncs.

- `cadence/scheduler.py` plans when jobs are due; see `docs/scheduler.md`
- `cadence/models.py` holds `Job`, `ScheduledRun` and `SchedulerError`
- `cadence/runner.py` runs handlers for each due job
- `cadence/history.py` stores completed and failed runs in memory
- `cadence/summary.py` builds a status list of registered jobs

Run the tests with `python3 -m unittest`.
