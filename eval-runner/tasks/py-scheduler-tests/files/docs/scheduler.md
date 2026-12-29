# Job scheduler

`Scheduler(clock, max_per_tick=None)` tracks repeating jobs and decides which
runs are due when `tick()` is called.

## Time and errors

- All times are naive `datetime` values (`tzinfo is None`), treated as UTC, for
  example `datetime(2026, 4, 6, 9, 0)`. Passing a timezone-aware `datetime` as
  `start_at`, `until`, or from `clock()` raises `SchedulerError`.
- The clock never moves backwards.
- Each call that needs the current time (`add`, `pause`, `resume`, `pause_all`,
  `resume_all`, `is_paused`, `next_run`, `tick`) reads `clock()` once and uses
  that single timestamp for the whole call.
- `max_per_tick`, when given (not `None`), must be an `int` (not `bool`) of at
  least `1`; otherwise `Scheduler(...)` raises `SchedulerError`.
- Every invalid argument or unknown job raises `SchedulerError`, a subclass of
  `ValueError`, and leaves existing jobs and pause state unchanged.

## Jobs and `add(job)`

A `Job` has:

- `name`: a non-empty string (not only spaces). Names are matched exactly.
  Adding a name that is already registered raises `SchedulerError`.
- `every_minutes`: a whole number (`int`, not `bool`) from `1` to `1440`.
- `start_at`: optional `datetime` that anchors the job's slot grid. Defaults to
  the current time when `add` is called.
- `days`: optional collection of three-letter lowercase weekday names: `mon`,
  `tue`, `wed`, `thu`, `fri`, `sat`, `sun`. `None` means every day. Passing a
  non-collection, an empty collection, a plain `str`, `bytes`, or `bytearray`,
  or an unknown name raises `SchedulerError`. Duplicate names are ignored.
  Changing the `days` collection after calling `add` has no effect on the
  registered job.
- `on_missed`: one of `"coalesce"` (default), `"skip"`, or `"catch_up"`.
- `max_catch_up`: optional positive `int` (not `bool`, at least `1`). Validated
  whenever given, used only when `on_missed` is `"catch_up"`, and ignored
  otherwise.
- `grace_minutes`: whole number (`int`, not `bool`) with
  `0 <= grace_minutes < every_minutes`. Defaults to `0`.
- `group`: optional non-empty string (not only spaces), matched exactly.
  Defaults to `None`.

`remove(name)` deletes a registered job (or raises `SchedulerError` if unknown).
Once removed, the same name may be added again as a fresh, unpaused job.
`job_names()` returns the registered names in alphabetical order.

## Scheduled slots

- A job's candidate times are `start_at`, `start_at + every_minutes`,
  `start_at + 2 * every_minutes`, and so on (never before `start_at`). Exact
  `timedelta(minutes=every_minutes)` steps are added without rounding seconds
  or microseconds.
- When `days` is set, only candidate times whose weekday is in `days` count as
  scheduled slots. Crossing a disallowed day does not reset the grid to
  midnight; the next scheduled slot is simply the next candidate time on an
  allowed day. Even `start_at` itself is skipped if its weekday is not in
  `days`.
- Slots strictly before the moment a job is added are never due and never count
  as missed, even under `"coalesce"` or `"catch_up"`. A slot equal to the add
  time does count as due.
- When `start_at` is in the past at the moment `add` is called, `start_at`
  still anchors the slot grid; the grid does not shift to the add time.

## Running with `tick()`

`tick()` inspects all active jobs at the current time `now` and returns a list
of `ScheduledRun(job, scheduled_for, ran_at)` values, where `ran_at` is `now`.

- A slot is due as soon as the clock reaches it (`slot <= now`).
- Once a slot has been emitted or dropped (including by a pause), it never runs
  again, so calling `tick()` again at the same timestamp does not return it a
  second time.
- The `days` filter checks each scheduled slot's own weekday, not the weekday
  when `tick()` is called.
- First, each active job with at least one unrun due slot (`slot <= now`) picks
  the due slots it wants to run according to `on_missed`:
  - `"skip"`: picks only the latest unrun due slot, and only if
    `now - slot <= timedelta(minutes=grace_minutes)`. `"skip"` only considers
    unrun slots (not slots already emitted, before the job was added, or dropped
    by a pause).
  - `"coalesce"`: picks only the latest unrun due slot, regardless of how many
    slots were due or how late `tick()` is.
  - `"catch_up"`: picks every unrun due slot in chronological order. When
    `max_catch_up` is set and more than `max_catch_up` slots are due, only the
    most recent `max_catch_up` slots are picked (in chronological order), and
    older missed slots are dropped permanently.
- Any older due slot not picked by a job's policy is dropped immediately.

## Tick limits and groups

- All picked runs from all active jobs are combined and sorted by
  `scheduled_for` ascending, then by `job` name in alphabetical order.
- Walking that sorted list from front to back:
  - If a run's `group` is not `None` and a run with the same `group` has already
    been emitted in this `tick()`, the run is skipped and left pending without
    counting toward `max_per_tick`.
  - Otherwise, the run is emitted. Once `max_per_tick` runs have been emitted
    (when `max_per_tick` is set), the loop stops and all remaining picked runs
    are left pending.
- For each job whose picked runs were all emitted (or empty), its next unrun
  slot advances past `now`. When a job has picked runs left pending (whether
  some or none of its picked runs were emitted), its earliest unemitted picked
  slot becomes its earliest unrun slot (`next_run`). Pending runs are not kept
  in a separate buffer: the next `tick()` picks due slots again from that point
  at the new clock time.

## Pauses and `next_run(name)`

- `pause(name, until=None)` starts or updates a per-job pause at `now`
  (inclusive) and drops every unrun slot of that job on or before `now`.
- `pause_all(until=None)` starts or updates a global pause at `now` (inclusive)
  and drops every unrun slot on or before `now` for all registered jobs.
- If `until` is given to `pause` or `pause_all`, it must be strictly after
  `now` (`until > now`); otherwise it raises `SchedulerError` and changes
  nothing. Calling `pause` or `pause_all` while already paused replaces its
  `until` value.
- A timed pause ends at `until` (exclusive). Slots at or after `until` are
  active even if `tick()` is not called until later.
- A global pause is tracked separately from per-job pauses and applies to all
  registered jobs, including jobs added while it is active. A job is paused at
  `now` whenever either its own pause or the global pause is active at `now`.
- While a job is paused, `tick()` emits nothing for it, and slots that fall
  during the pause are dropped instead of counting as missed once it is active
  again.
- `resume(name)` ends only that job's own active pause at `now` (exclusive).
  `resume_all()` ends only the active global pause at `now` (exclusive). If the
  targeted pause is not active at `now` (including when a timed pause already
  ended at `now >= until`), the call does nothing and keeps overdue slots
  intact.
- `is_paused(name)` returns `True` if the job is paused at `now` and `False`
  otherwise.
- `next_run(name)` returns the earliest unrun scheduled slot for the job (which
  may be before `now` if `tick()` has not yet been called since that slot).
  While the job is paused by one or both pauses, it returns `None` if either
  active pause has no `until`, and otherwise returns the earliest scheduled slot
  on or after the latest active `until`.
