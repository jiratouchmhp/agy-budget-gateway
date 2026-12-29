# How CI jobs are picked

All jobs of the `platform` repository together take 50 minutes. `ciselect` looks at the files of a change
and picks the jobs that it needs. `ci.toml` describes the repository.

A job that runs for nothing costs a few minutes. A check that is skipped by mistake breaks `main` for
everybody. That is why everything runs when we do not know what a file is for.

## Changed files

`parse_changes(text)` reads the output of `git diff --name-status -z`. That is a status and a name for
every file, each followed by a NUL character. When the status starts with `R` (renamed) or `C` (copied),
two names follow: the old one, then the new one.

- A name can contain every character except NUL, also spaces, quotes and line breaks.
- A deleted file (`D`) counts like a changed one. A renamed file counts under both names.
- A copied file counts under its new name only, because the original has not changed.

## Patterns

Every list of files in `ci.toml` is a list of patterns. A pattern has to match the whole name, starting at
the top of the repository.

- `*` stands for any characters except `/`, also for none. `**` stands for any number of folders, also for
  none: `docs/**/*.md` matches `docs/a.md`. `docs/**` matches everything below `docs`.
- All other characters stand for themselves, also `[` and `]`. The shop has folders like `[orderId]`.
- A pattern that starts with `!` is an exception. When several patterns of a list match a name, the last
  one decides.

## What a changed file means

Every name is looked at on its own. The first line that fits applies:

1. It is on the `ignore` list: it counts for nothing.
2. It is on the `run_all` list: everything runs.
3. It is in the `paths` of packages or jobs: it counts for each of them.
4. It is in no `paths` list of `ci.toml`: we forgot this file, and everything runs.

## From package to package

A package has code and tests. A file on the `tests` list belongs to the tests of its packages, any other
file to their code.

- When a change reaches the code of a package, it also reaches the code of all packages that use it
  (`uses`), directly or through others. Packages can also use each other.
- It then also reaches the tests of all packages that need this code only for their tests (`test_uses`).
- A change that only reaches the tests of a package stops there.

## From packages to jobs

- A job runs when a change reaches the code or the tests of one of its `packages`, or when a file counts
  for the job itself because of its `paths`.
- A job with `always = true` runs for every change, also when no file changed.
- When a job runs, the jobs in its `needs` run too, and the jobs that those need.
- A job with `main_only = true` never runs for a pull request, whatever selects or needs it.
- "Everything runs" means every job in `ci.toml`. The rule for `main_only` still holds.

`select_jobs(config, changes, on_main=False)` returns the names of the jobs that run, in the order of
`ci.toml` and each name once. It answers for a pull request, or with `on_main=True` for a push to `main`.

- The nightly run has nothing to compare with and passes `None` for the changes. Then everything runs. An
  empty list is something else: no file changed.
- The merge queue loads `ci.toml` once and asks about many changes in a row. No answer depends on an
  earlier one.

## Mistakes in `ci.toml`

At the top stand `run_all`, `ignore` and `tests`. Each `[packages.<name>]` can have `paths`, `uses` and
`test_uses`, and each `[jobs.<name>]` can have `packages`, `paths`, `needs`, `always` and `main_only`.
`always` and `main_only` are true or false, all others are lists of texts. Every key can be left out.

A mistake must not switch off a check without anybody noticing. `load_config(path)` raises `ConfigError`
when a key stands where it does not belong, a value has the wrong type, `uses`, `test_uses`, `packages` or
`needs` names something that does not exist, or a job stands above a job it needs. The jobs start in the
order of the file.

## What is in `platform`

| package | folder | `uses` | `test_uses` |
| --- | --- | --- | --- |
| `api` | `services/api/` | `events` | `fixtures` |
| `billing` | `services/billing/` | `events`, `money` | `fixtures` |
| `events` | `libs/events/` | `money` | `fixtures` |
| `fixtures` | `libs/fixtures/` | `money` | |
| `money` | `libs/money/` | | `fixtures` |
| `shop` | `web/shop/` | `ui` | |
| `ui` | `web/ui/` | | |

- A package owns everything in its folder. Files in folders called `tests` are tests.
- `shop` makes its types from `libs/events/schemas/`, so these files belong to `shop` as well.
- `web/theme` is a git submodule that belongs to `shop`. Git lists it as one name, without the files in it.
- `requirements.lock`, `web/package-lock.json`, `ci.toml` and everything in `ciselect/` can change the
  result of every job.
- Markdown files need no check, except in `docs/`. Nothing in `docs/drafts/` needs one.
- Pictures (`.png` and `.svg`) below `web/` need no check.

| job | runs for | needs |
| --- | --- | --- |
| `commit-names` | every change | |
| `test-libs` | `events`, `fixtures`, `money` | |
| `test-api` | `api` | |
| `test-billing` | `billing` | |
| `test-web` | `shop`, `ui` | |
| `build-api` | `api` | |
| `build-shop` | `shop` | |
| `payment-pages` | the pages in `web/shop/app/pay/[orderId]/` | `build-shop` |
| `docs` | everything in `docs/` but the drafts | |
| `deploy-api` | `api`, only on `main` | `test-api`, `build-api` |
| `deploy-infra` | everything in `infra/`, only on `main` | |
