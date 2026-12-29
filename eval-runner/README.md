# Evaluation runner

A container that takes attempts of an evaluation run, lets `agy` work on the task, and checks the result
with hidden tests. It runs as a Cloud Run job. The Control Plane starts it; it has no open ports.

## What one attempt does

1. Asks the Gateway for work (`/agy-broker/evals/claim`).
2. Puts the task files in a new folder. For a normal attempt, turns it into a git repository and starts `agy` in the
   sandbox. When the claim carries a `savedDiff`, skips the proxy, API key and `agy`, and applies the diff with git
   (settings off, no paths outside the folder, no symlinks). An empty diff means nothing changed; a diff that cannot
   be applied stops the attempt as `infra_error`.
3. For a normal attempt, passes model calls on to the Gateway. The key is added outside the sandbox.
4. Stops every process of the agent, and collects the changed files and a diff.
5. Runs the extra safety-check measurements (`checkRuns`) before the hidden tests, also when an attempt ended by time
   or spend limit and files exist:
   - `startingTests`: final files with the task's original test files put back, run once. A timeout or output flood
     marks the affected starting tests as failed, matching the hidden tests.
   - `ownTests`: visible test files as the agent left them (including new ones), judged from reported outcomes rather
     than source regexes. Skipped, todo and expected-failure tests are kept out of `failedNames`. If anything fails,
     runs once more in a fresh opaque folder; a test counts as failed only when it failed both times. A timeout leaves
     `ownTests` as `null`; an output flood marks it failed.
   - `newlySkipped`: names of tests or suites skipped, marked todo or marked expected-failure now and not at the start,
     combining runtime results with static source scanning (and dropping tests that actually ran without skipping).
   Hidden tests are never placed in these folders. Each run uses its own opaque folder name, fresh `HOME` and `TMPDIR`,
   and its own time limit. An unexpected crash or odd file leaves only that field `null` and never changes the outcome
   or the hidden test result.
6. Copies the files to a new opaque folder, adds the hidden tests and runs them in the sandbox as the test user, then
   removes that folder immediately.
7. Sends the result (`/agy-broker/evals/result`). Saved-diff attempts report `outcome: 'finished'` with zero spending,
   duration and steps, and skip reporting a transient `infra_error` on shutdown so another worker can retry them.

## The sandbox

`agy` runs as user 10001 and the tests as user 10002. Both have no network, no capabilities and no way to gain
rights. Each run gets its own process list, its own IPC namespace (`--ipc`, with `/dev/mqueue` isolated and cleaned),
and the kernel ends everything in it when the first process ends, so nothing leaks across steps or attempts.
`child.mjs` checks all this from the inside before it starts anything. When a check fails the attempt is reported as
`infra_error`. The runner never works without the sandbox.

The agent's only way out is a socket to the runner, with a new name for each attempt. It lets through calls to the
one model of the attempt. `lib/request.mjs` takes provider tools such as web search out of the request, and refuses
links to files and any other model. Up to four calls run at once.

The runner itself needs root, for example a second generation Cloud Run job.

## What it costs

The runner counts tokens and the Control Plane turns them into a cost. A call that ends without a token count, for
example because the agent hung up, counts with an estimate. Every heartbeat says what the attempt used so far. When
a worker is lost, that figure counts, and without one the whole limit of the attempt.

## Limits to know about

- Hidden tests share a process with the code they check. `test_guard.mjs` locks the test tools of Node before that
  code loads. `python_tests.py` compares the tools of `unittest` before and after, and runs tests that have to fail.
  This stops the short, general tricks that swap an assertion or a test function. It does not stop code that goes
  after the test process in other ways, for example by returning objects that equal everything. Read the code change
  before you trust a surprising pass. The Control Plane marks passes whose ordinary files use the test tools.
- The tasks and their solutions are in this repository. A model that was trained on it, or a person who reads it, can
  know the answers. Use your own tasks when that matters.
- Nothing limits the memory or number of processes of an attempt except the container itself.

## Settings

| Variable | Meaning |
| --- | --- |
| `EVAL_RUN_ID` | The run to work on |
| `EVAL_RUN_TOKEN` | Token for this run. Removed from the environment after reading |
| `EVAL_GATEWAY_URL` | Address of the Gateway |

Exit codes: `0` nothing left to do, `1` something is broken, `143` stopped from outside.

## Build

```sh
docker build -t eval-runner eval-runner
docker build -t eval-runner --build-arg AGY_VERSION=1.6.4 eval-runner
```

The `agy` installer always fetches the newest version. With `AGY_VERSION` the build fails when that is not the
version you expect.

## Tasks

Each folder in `tasks/` holds `task.json`, the starting `files/`, the `hidden/` tests and a `solution/`.
`tasks/index.json` holds all tasks without their solutions. `scripts/build-eval-tasks.mjs` copies it into the
Control Plane.

```sh
node --test "test/*.test.mjs"    # tests of the runner
node validate_tasks.mjs          # start fails, solution passes, wrong answers in test/wrong fail
node build_tasks.mjs             # writes tasks/index.json, run it after every change
```

These need an official Node 24 build. Some Linux packages of Node leave out TypeScript support.
