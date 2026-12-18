# Contributing to Antigravity Enterprise Budget Gateway

Thank you for helping improve Antigravity Enterprise Budget Gateway. This guide covers local development setup, test suites, security conventions, and pull request expectations.

## Prerequisites

- **Node.js `>= 24`** and **pnpm `>= 10`** (Control Plane API, shared types, React UI, and VS Code extension)
- **Python `>= 3.10`** (LiteLLM Gateway hooks, Model Armor adapter, and Python unit tests)
- **Go `>= 1.24`** (`agy-connect` CLI and loopback DPoP daemon)
- **Terraform `>= 1.7`** (only needed when editing `infra/terraform/`)

## Local Setup

```bash
make setup
make demo-local
```

This launches the Control Plane API on `http://localhost:8080` and the Admin Console / Developer Portal UI on `http://localhost:5173` backed by a seeded SQLite database (`Acme Global Financial`, `AUTH_MODE=dev_open`). Run `make clean` to reset local build artifacts and `.data/control-plane.db`.

For the full containerized stack (PostgreSQL, Redis, LiteLLM Gateway, and Control Plane), use `make docker-up`. See [docs/local-development.md](docs/local-development.md) for overrides and container credentials.

## Verification Before Opening a PR

Run the full four-language test suite and typecheck before pushing:

```bash
make build
make test-all
```

`make test-all` runs:

1. **TypeScript (Vitest):** Control Plane API, RBAC, budget engine, DPoP broker, and `/api/v1/broker/me/usage` isolation tests (`pnpm test`).
2. **Python (`unittest`):** Gateway Redis Lua reservation, Model Armor streaming window redaction, IAP relay, and loopback helper tests (`pnpm test:py`).
3. **VS Code / Antigravity Extension (`node --test`):** `client/agy-connect-vscode/test/extension.test.mjs`.
4. **Go CLI (`go test -race ./...`):** `client/agy-connect` DPoP token broker, keychain storage, and usage monitor TUI tests.

If you change Terraform modules under `infra/terraform/`, also validate formatting and syntax:

```bash
terraform -chdir=infra/terraform fmt -check -recursive
terraform -chdir=infra/terraform init -backend=false
terraform -chdir=infra/terraform validate
```

## Security and Engineering Conventions

- **No committed secrets or environment state:** Never commit `environments/<env>/` (other than `environments/example.env`), `*.tfvars`, `*.tfstate*`, `.terraform/`, API keys, GCP project IDs, or private customer domains.
- **No silent mock fallbacks in live endpoints:** In production (`SEED_MODE=bootstrap`), live endpoints must read real PostgreSQL, Redis, LiteLLM, and BigQuery state — never fabricate synthetic numbers when a dependency is unavailable.
- **Keep pricing synchronized:** Model pricing, long-context thresholds, and aliases must stay identical across `packages/shared/src/pricing.ts`, `gateway/callbacks.py`, and `gateway/config.yaml`.
- **Design for 1,000+ users:** All directory, audit, and policy tables must use server-side pagination and async search pickers rather than loading full-organization arrays into browser memory.
- **Keep docs synchronized:** When adding settings, sidebar views, or client CLI commands, update `README.md`, `DEMOGUIDE.md`, and the matching guide in `docs/`.

## Pull Request Process

1. Fork or branch from `main` using a descriptive branch name (e.g., `fix/redis-reservation-rounding` or `docs/add-intune-notes`).
2. Keep pull requests focused on a single feature, bug fix, or documentation update.
3. Fill out the PR template checklist and confirm all GitHub Actions CI checks pass.
4. For security vulnerabilities, follow [SECURITY.md](SECURITY.md) instead of opening a public issue.
