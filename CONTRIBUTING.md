# Contributing to Antigravity Enterprise Budget Gateway

This guide explains how to set up your workstation, run all four test suites, follow project conventions, and submit a pull request.

## Prerequisites

Install these runtimes before running builds or tests locally:

| Tool | Minimum version | Used for |
| :--- | :--- | :--- |
| Node.js | `>= 24` | Control Plane API, shared types, React UI, and VS Code extension |
| pnpm | `>= 10` | TypeScript workspace package management |
| Python | `>= 3.10` | LiteLLM Gateway hooks, Model Armor adapter, and Python unit tests |
| Go | `>= 1.24` | `agy-connect` CLI and local loopback token daemon |
| Terraform | `>= 1.7` | Infrastructure modules under `infra/terraform/` (optional otherwise) |

## Local setup

Clone the repository and launch the seeded local demo stack:

```bash
git clone https://github.com/cloud-gtm/antigravity-enterprise-budget-gateway.git
cd antigravity-enterprise-budget-gateway
make setup
make demo-local
```

This starts the Control Plane API on `http://localhost:8080` and the Admin Console and My Workspace UI on `http://localhost:5173`. Local demo mode uses a seeded SQLite database (`Acme Global Financial`) with `AUTH_MODE=dev_open`. Run `make clean` whenever you want to wipe build outputs and reset `.data/control-plane.db`.

To test the full containerized stack with PostgreSQL, Redis, LiteLLM Gateway, and Control Plane, run `make docker-up`. See [Local Development](docs/local-development.md) for environment overrides and container credentials.

## Verification before opening a PR

Run the full build and all four language test suites before pushing your branch:

```bash
make build
make test-all
```

`make test-all` runs four suites:

| Suite | Command | Coverage |
| :--- | :--- | :--- |
| TypeScript (Vitest) | `pnpm test` | Control Plane API, RBAC, budget engine, token broker, and `/api/v1/broker/me/usage` isolation |
| Python (`unittest`) | `pnpm test:py` | Gateway Redis Lua budget reservation, Model Armor streaming redaction, IAP relay, and loopback helpers |
| VS Code / Antigravity extension | `node --test` | `client/agy-connect-vscode/test/extension.test.mjs` |
| Go CLI | `go test -race ./...` | `client/agy-connect` token broker, OS keychain storage, and usage monitor TUI |

If your change touches Terraform files under `infra/terraform/`, run formatting and validation checks too:

```bash
terraform -chdir=infra/terraform fmt -check -recursive
terraform -chdir=infra/terraform init -backend=false
terraform -chdir=infra/terraform validate
```

## Security and engineering conventions

Follow these rules on every change:

- **Keep secrets and environment state out of git.** Never commit anything under `environments/<env>/` (except `environments/example.env`), `*.tfvars`, `*.tfstate*`, `.terraform/`, API keys, GCP project IDs, or private customer domains.
- **Never fall back to mock data in live endpoints.** When `SEED_MODE=bootstrap`, live routes must read real PostgreSQL, Redis, LiteLLM, and BigQuery data. Return an explicit error instead of fabricating numbers if a dependency is down.
- **Keep model pricing synchronized.** Model rates, long-context thresholds, and aliases must match across `packages/shared/src/pricing.ts`, `gateway/callbacks.py`, and `gateway/config.yaml`.
- **Design views for 1,000+ users.** Use server-side pagination and async search pickers for all directory, audit, and policy tables. Never load full-organization arrays into browser memory or raw `<select>` dropdowns.
- **Update documentation with code changes.** When adding settings, UI views, or client commands, update [README.md](README.md), [DEMOGUIDE.md](DEMOGUIDE.md), and the matching guide under `docs/` (or client READMEs under `client/`).

## Pull request process

1. Create a branch from `main` with a clear name, such as `fix/redis-reservation-rounding` or `docs/add-intune-notes`.
2. Keep each pull request focused on a single feature, bug fix, or documentation update.
3. Complete the pull request checklist and verify that all GitHub Actions CI checks pass.
4. Report security vulnerabilities privately using [SECURITY.md](SECURITY.md) instead of opening a public issue.
