# How the build works

The build runs the steps in `build.json` and keeps their results in a cache. It makes two promises:

1. After a build, the outputs are exactly what a build from scratch would give, that is, a build with an
   empty cache and no old outputs. (When `only` is given, this applies to the selected steps.)
2. A step only runs when something it uses has changed.

## Steps

`build.json` holds `steps` and may also hold `pools`, a map from pool name to the most steps in that pool
that may run their action at the same time (a whole number of at least `1`).

A step has these fields and no others. Only `name` and `action` are required.

| Field | Meaning |
| --- | --- |
| `name` | Different for every step |
| `action` | The action that does the work, see `src/actions.ts` |
| `inputs` | Files the action reads |
| `outputs` | Files the action writes |
| `after` | Steps whose outputs the action reads |
| `env` | Environment variables the action reads |
| `settings` | Values for the action |
| `cache` | `false` if the step has to run every time, for example because it asks a server |
| `deps` | Path of a text file where the action lists extra input files it read |
| `pool` | Name of a pool from `pools` that limits how many steps run at once |

- Paths start at the project folder. A path that ends in `/` is a folder and stands for all files below
  it. Any other path is one file.
- "The steps before" a step are the ones in its `after`, the ones in their `after`, and so on.
- A step lists everything its action reads, and nothing else. A missing entry gives old results, and a
  needless one makes the step run for nothing. Only the outputs of the steps before it do not have to be
  listed in `inputs`.
- In an input folder, files and folders whose name starts with a dot are ignored, because editors keep
  their own files there. If an action needs such a file, the step lists it by its full path. This is only
  about inputs. For outputs every file counts, whatever its name is.

## What counts as a change

A step uses

- its action, by name and `version`,
- its `settings`. The order of the fields in an object means nothing, at any depth. The order of a list
  does,
- the variables in `env`. A variable that is not set is not the same as an empty one,
- its input files, and all outputs of the steps before it,
- the paths in `outputs` (and `deps`, if set).

Nothing else counts. The order of the entries in `inputs`, `outputs`, `after` and `env` means nothing, and
neither does the place of the project folder, because several working copies share one cache. `pool` and
`pools` do not count either: changing them does not cause a step to run again.

Two files are the same when they have the same path, the same bytes and the same execute permission. Time
stamps mean nothing: they change whenever someone switches branches.

- In `inputs` and `deps`, symbolic links are followed. If a link (or a folder link on the way) is missing
  its target, forms a cycle, or resolves outside the project folder, the step fails (and its outputs and
  `deps` file are removed). Inside an input folder, a link whose name starts with a dot is ignored before it
  is followed. For `deps`, the forbidden-output check applies to the resolved target path as well as the
  link path, and the `deps` file itself must be a regular file, not a symbolic link.
- In `outputs`, symbolic links are not followed: they are stored as links by their raw link target text, and
  restored as links with the same target text (even when the target does not exist). Two output links are
  the same when they have the same path and the same target text; an output link is never the same as a
  regular file. Output links count `0` bytes toward `maxBytes`. A symbolic link at an output file path
  counts as present even when its target does not exist. When removing, reading or restoring a declared
  output path (including its parent folders inside the project folder, such as `dist` for `dist/a.txt`),
  never follow an existing symbolic link: replace or remove the link itself instead.

## Extra inputs (`deps`)

Some actions only learn which extra files they need while they run, such as imported templates or style
sheets. A step can set `deps` to the path of a text file where the action writes those extra files, one path
per line. Blank lines and duplicate paths are ignored.

- Each listed path starts at the project folder and must name one existing file (not ending in `/`, not a
  folder, not absolute, not leading out of the project folder, and not the project folder itself).
- A listed path must not overlap an output of the step itself, nor an output of any step that is not among
  the steps before it. Outputs of steps before this one may be listed.
- Unlike an input folder, a file whose name starts with a dot counts when listed in `deps`, because it is
  named directly.
- The build removes the `deps` file right before the action runs, and also when the step fails or is skipped
  (unless the step was left out by `only`). It is not an output: it is not included in the inputs of later
  steps and does not need to be restored on a cache hit.
- If the `deps` file is missing or is a folder after the action finishes, or contains any invalid path, the
  step fails (even when `cache` is `false`), its outputs and `deps` file are removed, and nothing is stored.
- A line in `deps` starting with `!` (for example `!overrides/page.html`) records a path the action checked
  and found absent. The path after `!` follows the same path rules (relative, not ending in `/`, inside the
  project folder, not overlapping an output of the step itself or of any step not before it), and must not
  exist at all when the action finishes (not as a file, folder or broken symbolic link); otherwise the step
  fails.
- For a step with `deps`, the cache records each extra file's normalized path, bytes and execute permission,
  plus each `!` path, together with the stored result. On a later build, a stored result matches only if
  every extra file it recorded still exists as a file inside the project folder with the same bytes and
  execute permission, and every `!` path is still absent (not a file, folder or symbolic link). When a
  parent folder along a `!` path does not exist or is a regular file, the path counts as absent. However, a
  parent symbolic link that is broken, forms a cycle, resolves outside the project folder, or resolves into
  a forbidden output still fails the step.
- If a step runs again because an extra file changed, the new result is stored alongside the old one, so
  switching back still hits the cache (unless the old result was dropped for `maxBytes`). Each stored result
  checks only the extra files from its own run, so changing a file that a run no longer listed does not
  cause a rebuild.

## The cache

When the cache has a result for the same state, the action does not run and the step is `cached`.

- The outputs are then put back as they were when the result was stored. Missing files come back, changed
  files are replaced, and files that were not there are removed. Extra folders inside a declared output
  folder that were not part of the stored result are removed too.
- Files that are already right are not written again. (The same applies to unchanged output symbolic links.)
  The upload script sends every file that has a new time stamp.
- A stored result never changes when somebody edits a file in the project.
- Keep each stored result's files separate so that damaging one result (or one stored variant of a step
  with `deps`) does not damage another.
- A crash or a full disk can leave a damaged result behind, with a file that is missing, empty or cut off. A
  damaged result counts as no result and is removed when found: the step runs, and its new result takes the
  place of the old one. Other intact variants of the same step remain usable.
- If anything the step uses changes while its action is running (including an extra file or `!` path written
  to `deps`), the result is not stored. We cannot know which version the action has read.
- When `maxBytes` is given on `build`, the cache keeps the total size of its valid stored results at most
  `maxBytes` bytes. The size of a stored result is the sum of the byte sizes of its output files only (not
  any helper files the cache keeps for itself). Each stored result is counted on its own, even when two
  results hold identical file bytes, and each stored variant of a step with `deps` counts as its own stored
  result with its own size and use order.
- Every time a result is stored or returned from the cache (`cached`), it becomes the most recently used
  result. Keep this order inside the cache itself (not in file time stamps, wall-clock time or only in
  memory), because several processes share the cache and two builds can finish in the same millisecond.
  Separate processes may read and write the shared cache at the same time without corrupting stored results,
  breaking the use order, or leaving the total size above `maxBytes`.
- If a single result is larger than `maxBytes`, it is not stored and all existing results are left alone.
- Otherwise, right after storing a result, if the total size of all valid stored results is over `maxBytes`,
  remove the least recently used results one by one until the total is at most `maxBytes`. Damaged results
  do not count toward the limit and are removed when found.
- Replacing an existing or damaged result counts its bytes only once (and marks it most recently used).
  Trimming happens only right after a result is stored — not on a cache hit, not when `cache` is `false`,
  not when storing is skipped because something changed during the run, and not when a result is skipped
  because it is larger than `maxBytes`.

## Running the steps

- When `only` is given on `build`, only those steps and the steps before them are selected to be built. All
  other steps are left alone: they get the status `skipped`, and their existing outputs and `deps` files are
  not removed, even if a step before them failed. An empty `only: []` selects no steps: nothing runs, every
  step is `skipped`, and no outputs are removed.
- When a selected step is ready (all steps before it are `ran` or `cached`), its inputs and cache are
  checked without waiting for `jobs` or `pool`:
  - If one of its inputs does not exist, it fails right away, and its outputs and `deps` file are removed.
  - If `cache` is not `false` and the cache has a valid matching result, the outputs are put back right away
    and the step is `cached`, without taking a `jobs` or `pool` slot.
  - Otherwise, the step waits to run its action until fewer than `jobs` actions are running and, if it sets
    `pool`, fewer than that pool's limit are running in that pool. When it gets a slot, check its inputs and
    cache again against the current files on disk before running its action: if an input is now missing, it
    fails right away; if a valid matching result is now in the cache, restore it as `cached` without running
    its action; in either case free the slot immediately. Otherwise run and store using the current state.
- When several steps are waiting to run their action, pick the one further up in `build.json` whose pool has
  a free slot. A step waiting on a full pool does not hold up a step further down that has no pool or a pool
  with a free slot.
- Like `jobs`, `pools` apply within one build; builds of different folders have their own slots. When an
  action finishes or fails, its `jobs` and `pool` slots are freed right away.
- The old outputs (and `deps` file) of a step are removed right before its action runs.
- An action gets its own copy of the settings, and only those environment variables that its step lists.
- A step fails when its action throws, when one of its inputs does not exist, or when one of its output files
  is missing afterwards. An output folder may be empty or missing.
- When a step fails, every selected step that has it among the steps before it is skipped. All other
  selected steps still run, and their results are stored.
- The outputs (and `deps` file) of failed steps and of selected steps skipped because a step before them
  failed are removed, so that nobody uploads half a site or the pages of last week.
- The dev server calls `build` whenever a file is saved, also while a build is still running. Builds of the
  same project folder run one after another in the order of the calls, even when an earlier one fails or is
  refused. Two paths that point to the same folder (including through a symbolic link) count as the same
  project folder. Builds of different folders do not wait for each other.
- `build` snapshots `config` (including `pools` and nested `settings`), `env` and `only` at the moment it is
  called, so changing those objects afterwards (while waiting or running) has no effect on that build, and
  `build` never changes them.
- If `signal` is given and aborts before the build starts (already aborted at call time, or aborted while
  waiting in the project queue), `build` resolves immediately without waiting for earlier builds, checking
  `build.json`, running anything, changing any file, or blocking later builds; `ok` is `false`, `aborted` is
  `true`, and every step in `config.steps` is marked `skipped`.
- If `signal` aborts while a build is running, running actions see `context.signal` aborted. Do not check,
  restore or start any further steps. Wait for all already-running actions to finish before returning and
  before starting the next queued build of the same folder. Already-running actions that succeed still keep
  their outputs and store their cache result (unless something they use changed or `cache` is `false`);
  those that fail still remove their own outputs and `deps` file. Steps that had not started running are
  marked `skipped`, and once `signal` has aborted their existing outputs and `deps` files are left alone
  (even if an in-flight step before them fails while finishing).

`build` returns when nothing is running any more. `ok` is true when no step failed and the build was not
aborted; `aborted` is `true` when `signal` was aborted before the build finished (and `false` or omitted
otherwise). `steps` is always in the order of `build.json` and holds every step's `name`, its `status`
(`ran`, `cached`, `failed` or `skipped`) and, for a failed step, the `error` text.

## Mistakes in build.json

`checkConfig` returns all mistakes as `{ step, code }`, once per step and code. If there are any, `build` is
refused: it rejects with a `ConfigError` that has the same list in `problems`, and nothing is run or changed.
When `only` is given, the whole `build.json` is still checked first (including steps outside `only`), and if
`only` names a step that does not exist, `build` is also refused with `ConfigError`, reporting
`{ step: name, code: 'unknown-step' }` once per missing name alongside any mistakes in `build.json`.

| Code | Meaning |
| --- | --- |
| `unknown-field` | The step has a field that is not in the table above |
| `unknown-action` | There is no such action |
| `unknown-step` | `after` names a step that does not exist |
| `unknown-pool` | `pool` names a pool that is not in `pools`, or whose limit is not a whole number of at least `1` |
| `name-taken` | A step further up has the same name |
| `bad-path` | An input, output or `deps` is absolute, leads out of the project folder or is the project folder itself (or `deps` ends in `/`) |
| `loop` | The step is among the steps before itself |
| `output-taken` | An output or `deps` overlaps with an output or `deps` of a step further up |
| `own-output` | An input overlaps with an output of the same step, or `deps` overlaps with an input or output of the same step |
| `missing-after` | An input overlaps with an output of another step that is not among the steps before this one |

Two paths overlap when they are the same or when one is inside the other. `./dist/a.css` and `dist/a.css` are
the same path. `dist/docs/` and `dist/docs-old/` do not overlap.
