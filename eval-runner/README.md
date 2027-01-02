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
rights. Each run gets its own process list, its own IPC namespace (`--ipc`, with `/dev/mqueue` isolated without
silently ignoring unmount failures), and per-process `prlimit` caps (`RLIMIT_NPROC`, `RLIMIT_AS`, `RLIMIT_FSIZE`,
`RLIMIT_NOFILE`, `RLIMIT_CPU`, with soft equal to hard). The kernel ends everything in the PID namespace when the
first process ends, so nothing leaks across steps or attempts. `sandbox.mjs` and `child.mjs` verify all of this and
fail closed when the host or child IPC namespace cannot be read, or when `/dev/mqueue` remains shared. When a check
fails the attempt is reported as `infra_error`. The runner never works without the sandbox.

The agent's only way out is a Unix socket to the runner, with a new random folder for each attempt (`0o710` on the
folder and `0o660` on `model.sock`, owned by `0:10001` so only the runner and `agent` user can open it). It lets
through calls to the one model of the attempt. `lib/request.mjs` takes provider tools such as web search out of the
request, and refuses links to files and any other model. Up to four model calls run at once, each subject to an
upstream socket timeout (`DEFAULT_UPSTREAM_TIMEOUT_MS`, 180 s). `GET /v1beta/models` is cached, single-flight
deduplicated, size-bounded, rate-capped per attempt, and blocked once an attempt halts. Attempt timeouts are clamped
to a local `MAX_TIMEOUT_SEC` hard ceiling (1800 s).

Saved-diff re-checks run `git apply` unprivileged via `setpriv` dropped to the `agent` UID/GID (never as root).
Python tests receive their one-time reporting sentinel over a private pipe file descriptor (`--sentinel-fd 3`,
closed immediately before importing untrusted code) instead of `argv`, so `/proc/<pid>/cmdline` and `sys.orig_argv`
never expose it.

The runner itself needs root to set up namespaces and drop privileges, for example a second generation Cloud Run job.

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
- Per-process `prlimit` caps guard against runaway processes, file sizes, open descriptors, CPU time, and address
  space inside the container (which still bounds aggregate RSS at the Cloud Run memory limit). Dedicated cgroup v2
  slices and a seccomp-bpf filter are not applied inside the container. In unprivileged local tests using a user
  namespace, `RLIMIT_NPROC` is skipped because Linux accounts it per host real UID.

## Settings

| Variable | Meaning |
| --- | --- |
| `EVAL_RUN_ID` | The run to work on |
| `EVAL_RUN_TOKEN_FILE` | Preferred path to a mounted secret file holding the run token. Takes precedence over `EVAL_RUN_TOKEN` |
| `EVAL_RUN_TOKEN_SECRET` | Preferred Secret Manager resource (`projects/<project>/secrets/<name>/versions/<ver>`) fetched via Workload Identity. Takes precedence over `EVAL_RUN_TOKEN` |
| `EVAL_RUN_TOKEN` | Fallback token when neither `EVAL_RUN_TOKEN_FILE` nor `EVAL_RUN_TOKEN_SECRET` is set. Removed from the environment after reading |
| `EVAL_GATEWAY_URL` | Address of the Gateway |
| `EVAL_CA_CERT_PATH` | Optional extra PEM CA bundle appended to system roots (for private VPC or internal ALB TLS) |
| `EVAL_CLIENT_CERT_PATH` | Optional PEM client certificate for mTLS (requires `EVAL_CLIENT_KEY_PATH`) |
| `EVAL_CLIENT_KEY_PATH` | Optional PEM client key for mTLS (requires `EVAL_CLIENT_CERT_PATH`) |
| `EVAL_CLIENT_KEY_PASSPHRASE_FILE` | Optional file containing the passphrase for an encrypted mTLS client key |
| `EVAL_TLS_SERVERNAME` | Optional TLS SNI hostname override when connecting through a private endpoint |
| `EVAL_HTTPS_PROXY` / `EVAL_HTTP_PROXY` | Optional egress proxy URLs (fall back to `HTTPS_PROXY` / `HTTP_PROXY`) |
| `EVAL_NO_PROXY` | Optional comma-separated hosts/suffixes bypassing the egress proxy (falls back to `NO_PROXY`) |
| `EVAL_RLIMIT_NPROC` | Optional override for `RLIMIT_NPROC` (default `256`) |
| `EVAL_RLIMIT_AS_BYTES` | Optional override for `RLIMIT_AS` in bytes (default `3221225472`) |
| `EVAL_RLIMIT_FSIZE_BYTES` | Optional override for `RLIMIT_FSIZE` in bytes (default `268435456`) |
| `EVAL_RLIMIT_NOFILE` | Optional override for `RLIMIT_NOFILE` (default `1024`) |
| `EVAL_RLIMIT_CPU_SEC` | Optional override for `RLIMIT_CPU` in seconds (default `900`) |
| `EVAL_MAX_TIMEOUT_SEC` | Optional lower cap on attempt timeout in seconds (always clamped to `1800`) |
| `EVAL_UPSTREAM_TIMEOUT_MS` | Optional upstream HTTP socket inactivity timeout in ms (default `180000`) |

When enabling `EVAL_RUN_TOKEN_SECRET` on the Control Plane (`EvalRunnerJob`), grant the Control Plane service account
`roles/secretmanager.secretVersionAdder` (and `secretVersionDestroyer` for failed-launch cleanup) on that `agy-*`
secret, and grant the runner service account `roles/secretmanager.secretAccessor` on that secret.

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
