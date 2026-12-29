# ciselect

Picks the CI jobs that a change of our `platform` repository needs.

```sh
git diff --name-status -z origin/main...HEAD | python3 -m ciselect
```

This prints the jobs for a pull request, one per line. `--main` asks for a push to `main`. `--all` does not
look at the changes. The nightly run uses it.

- `ci.toml` describes `platform`: its packages, its jobs, and which files belong to them
- `ciselect/` reads the changes and picks the jobs
- `docs/ci-selection.md` how the jobs are picked, and what is in `platform`

A release copies `ci.toml` and `ciselect/` to the top of `platform`. The code of `platform` itself is not in
this repository.

Run the tests with `python3 -m unittest`.
