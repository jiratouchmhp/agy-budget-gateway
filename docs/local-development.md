# Local Development and Contributing

Run the gateway locally with SQLite or Docker Compose, execute all four test suites, and find where each part of the system lives in the repo.

## Prerequisites

Install these tools before running local builds or tests:

| Tool | Minimum Version | Needed For |
| :--- | :--- | :--- |
| Node.js | `>= 24` | Control Plane API, shared package, React UI, and VS Code extension tests |
| pnpm | `>= 10` | Workspace installs, builds, and scripts |
| Python | `>= 3.10` | Gateway callback unit tests |
| Go | `>= 1.25` | Building `client/agy-connect` and running `make test-go` / `make test-all` |
| Docker and Docker Compose *(optional)* | Current | Running the full multi-container stack (`make docker-up`) |

## Option A: Fast Local Demo and Dev (SQLite + Seeded Dataset)

Launch a working local environment with no PostgreSQL, Redis, or GCP setup:

```bash
make demo-local
```

`make demo-local` installs workspace dependencies if `node_modules` is missing, builds `@agy/shared`, and starts both watchers with `AUTH_MODE=dev_open`, `SEED_MODE=demo`, and `ENABLE_GATEWAY_SIMULATOR=true`:

| Endpoint | URL | Notes |
| :--- | :--- | :--- |
| Control Plane API | `http://localhost:8080` | Fastify + `tsx watch`; health check at `http://localhost:8080/healthz` |
| Admin Console | `http://localhost:5173` | Vite + React 19; proxies `/api`, `/gateway`, and `/healthz` to `:8080` |
| **My usage** (Portal) | `http://localhost:5173/me` | Developer self-service view (legacy `/?mode=portal` redirects here) |

For daily coding—or when passing custom env vars—install dependencies once and start the watchers directly:

```bash
make setup
make dev
```

You can also invoke pnpm directly:

```bash
pnpm install && pnpm dev
```

When `NODE_ENV=development` runs without `DATABASE_URL` or `REDIS_HOST`, the API uses local defaults:

- Built-in Node SQLite at `.data/control-plane.db`.
- An in-memory atomic budget engine matching `gateway/redis_budget.lua`.
- `AUTH_MODE=dev_open`, removing the login wall so you can switch roles in the UI.
- `SEED_MODE=demo`, seeding the **Acme Global Financial** org, BUs, teams, users, spend history, alerts, and traces. (In production PostgreSQL deployments, `SEED_MODE=demo` is blocked at startup so customer Day-0 environments always boot clean with `SEED_MODE=bootstrap`; pass `ALLOW_DEMO_SEED_IN_PROD=true` only for isolated evaluation stacks.)
- `ENABLE_GATEWAY_SIMULATOR=true`, letting **Models → Test a model** and **Savings → Try a change** run offline without Vertex AI.

Clear build outputs and reset `.data/` SQLite state anytime:

```bash
make clean
```

## Option B: Full Local Stack (`make docker-up`)

Run PostgreSQL, Redis, the LiteLLM Gateway, and the production Control Plane container together:

```bash
make docker-up
```

`docker-compose.yml` builds and starts four containers:

| Service | Port | Notes |
| :--- | :--- | :--- |
| `postgres` | `5432` | `postgres:16-alpine`; initializes `agy_control_plane` from `db/schema.sql` |
| `redis` | `6379` | `redis:7-alpine` with AOF persistence and password auth |
| `gateway` | `4000` | LiteLLM proxy (`./gateway/Dockerfile`); `MODEL_ARMOR_ENABLED=false` by default |
| `control-plane` | `8080` | Unified API + compiled React UI (`apps/api/Dockerfile`); runs with `AUTH_MODE=local_pilot`, `IDP_PROVIDER=standalone_local`, and `SEED_MODE=bootstrap` (seeds the 5 default 1P Google models: `gemini-helium`, `gemini-4-hydrogen`, `gemini-4-neon`, `gemini-4-carbon`, `gemini-4-argon`, plus live Dynamic Model Garden MaaS discovery) |

Open `http://localhost:8080` and sign in with the local bootstrap credentials from `docker-compose.yml`:

- **Email:** `admin@local.dev`
- **Password:** `local-admin-password-change-me` (override with `BOOTSTRAP_ADMIN_PASSWORD`)

To test real Vertex AI or Model Armor calls from the Docker Gateway, set `GCP_PROJECT_ID`, `GCP_REGION`, and `MODEL_ARMOR_ENABLED=true`, and mount your ADC credentials file into the `gateway` container.

Stop containers and remove local PostgreSQL and Redis volumes:

```bash
make docker-down
```

## Running Tests and Builds

Run all four test suites in one command—TypeScript Vitest, Python `unittest`, VS Code extension `node --test`, and Go `go test -race`:

```bash
make test-all
```

Individual build and test targets:

| Make Target | Underlying Command | What It Runs |
| :--- | :--- | :--- |
| `make typecheck` | `pnpm typecheck` | Builds `@agy/shared` and typechecks all TypeScript workspaces |
| `make build` | `pnpm typecheck && pnpm build` | Typechecks and builds `@agy/shared`, `@agy/api`, and `@agy/web` |
| `make test-all` | `make test && make test-vsix && make test-go` | Runs all four suites: Vitest, Python `unittest`, VSIX `node --test`, and Go `go test -race` |
| `make test` | `pnpm test && pnpm test:py` | Vitest suites (`apps/api/src/tests/` and `apps/api/src/__tests__/`) plus Python tests |
| `make test-py` | `pnpm test:py` | Python `unittest` suites in `gateway/tests/` |
| `make test-vsix` | `cd client/agy-connect-vscode && npm test` | VS Code and Antigravity IDE extension (`agy-connect.vsix`) unit tests |
| `make test-go` | `cd client/agy-connect && go test -race ./...` | Go `agy-connect` CLI broker, keychain, URI handler, and usage monitor tests |

To test the extension in a real VS Code with Antigravity and a mock gateway, build it and run the end-to-end test. It is not part of `make test-all`, and it downloads VS Code and Antigravity on the first run:

```bash
node client/agy-connect-vscode/scripts/build_vsix.mjs --out /tmp/agy-connect.vsix
node client/agy-connect-vscode/test/e2e/run.mjs --vsix /tmp/agy-connect.vsix
```

## Code Layout for Contributors

| Path | Responsibility |
| :--- | :--- |
| `setup.sh` | Day-0 prerequisite check (`--doctor`) and interactive or non-interactive environment wizard |
| `packages/shared/src/` | Shared types (`types.ts`, `series.ts`, `home.ts`), Zod schemas (`schemas.ts`), pricing and micro-USD math (`pricing.ts`), FinOps engine (`finopsEngine.ts`), tool analytics (`toolAnalyticsEngine.ts`), plain-language labels (`labels.ts`), and finding rules (`findings/`) |
| `apps/api/src/routes/` | Fastify HTTP routes: `alerts.ts`, `analytics.ts` (push-down deep-dive analytics across Adoption, People, Models, Health, Guardrails, and Audit), `auth.ts`, `broker.ts`, `budgetLimits.ts`, `context.ts`, `finops.ts`, `hierarchy.ts`, `home.ts`, `identity.ts`, `inbox.ts`, `liveGateway.ts`, `logs.ts`, `models.ts`, `oidcSso.ts`, `onboarding.ts`, `overview.ts`, `partnerAuth.ts`, `portal.ts`, `series.ts`, `setup.ts`, `tools.ts` (dual-layer gateway wire + client OTLP tool diagnostics), `topups.ts` |
| `apps/api/src/services/` | Core services: `alertDispatcher.ts`, `bigqueryTelemetry.ts`, `brokerCrypto.ts`, `budgetEngine.ts`, `cloudTraceClient.ts`, `idpAdapter.ts`, `idpDirectorySync.ts`, `idpLiveTest.ts`, `inbox/`, `litellmClient.ts`, `modelArmorSim.ts`, `modelOnboardingService.ts`, `multiIdpUserResolver.ts`, `personalUsageService.ts`, `rateLimiter.ts`, `sessionAuth.ts`, `telemetryAggregator.ts` |
| `apps/api/src/db/` | SQLite (`repository.ts`), PostgreSQL (`pgRepository.ts`), shared chart-series queries (`seriesQueries.ts`), `bootstrap.ts` (`SEED_MODE=bootstrap`), and `seed.ts` (`SEED_MODE=demo`) |
| `apps/api/src/idpSyncJob.ts` | Cloud Run v2 Job entrypoint for scheduled 15-minute IdP directory sync |
| `apps/api/src/maintenanceJob.ts` | Cloud Run v2 Job entrypoint for hourly unusual-spend checks, prompt retention, and expired top-up cleanup |
| `apps/api/src/finopsDigestJob.ts` | Cloud Run v2 Job entrypoint for optional weekly FinOps digest emails (`SKIP_SCHEMA_INIT=true`) |
| `apps/api/src/bootstrapResetJob.ts` | Cloud Run v2 Job entrypoint for scoped staging DB and Redis reset |
| `apps/web/src/pages/` | React 19 pages for the 14-link navigation (`HomePage`, `InboxPage`, `CostsPage`, `SavingsPage`, `AdoptionPage`, `ChargebackPage`, `BudgetsPage`, `PeoplePage`, `ModelsPage`, `GuardrailsPage`, `AccessPage`, `AuditPage`, `SystemHealthPage`, `SettingsPage`), plus `DeveloperPortalPage` (`/me`), `OnboardingWizardPage`, and `AuthGatePage` |
| `gateway/` | LiteLLM `config.yaml`, `callbacks.py` (compat, Model Armor, hierarchical budget), `custom_auth.py` (DPoP and broker auth), `otel_ingest.py`, `redis_budget.lua`, `entrypoint.sh`, and Python tests (`tests/`) |
| `eval-runner/` | Evaluation runner: runs `agy` on test tasks in a sandbox, with the tasks (`tasks/`) and its tests (`test/`). After changing a task, run `node eval-runner/build_tasks.mjs`, then `node scripts/build-eval-tasks.mjs` |
| `client/` | Go 1.25 broker CLI (`agy-connect/`), immutable VS Code and Antigravity extension (`agy-connect-vscode/`), shared JS/Go conformance suite (`conformance/`), and MDM profiles for Jamf, Intune, and Linux (`mdm/`) |
| `packaging/` | Native installer specs and build scripts: macOS `.pkg` (`macos/`), Windows `.msi` (`windows/`), Linux `.deb`/`.rpm` (`linux/`), Homebrew formula (`homebrew/`), and WinGet manifest (`winget/`) |
| `config/` | Neutral `starter-bootstrap.json` and four IdP templates under `config/templates/` |
| `environments/` | Tracked `example.env` plus gitignored per-environment `deploy.env` and `bootstrap.json` files |
| `infra/terraform/` | Modular GCP Terraform: `networking`, `security`, `data`, `observability`, `cloud_run`, and `test_vm` |
| `infra/scripts/` | `deploy.sh`, `bootstrap_gcp.sh`, and `destroy.sh` |
| `scripts/verify.sh` | Live 8-gate HTTPS verification script |

### Contributor guidelines

- Keep model rates, aliases, and long-context rules identical across `packages/shared/src/pricing.ts`, `gateway/callbacks.py`, and `gateway/config.yaml`.
- Run `make build` and `make test-all` before opening a pull request.
- Never commit `environments/<env>/` (other than `environments/example.env`), `infra/terraform/terraform.tfvars`, `*.tfstate*`, `.terraform/`, or real project IDs and secrets.

## Related Guides

- [Demo Guide](../DEMOGUIDE.md): Local preview (`make demo-local`) and live walkthrough script.
- [Contributing](../CONTRIBUTING.md): PR checklist, four-language test expectations, and engineering conventions.
- [Getting Started](getting-started.md): Deploying to Google Cloud and running live verification.
- [Infrastructure and Security](infrastructure.md): GCP resource layout and enforcement internals.
- [Day-2 Operations](operations.md): Production operations, secret rotation, and troubleshooting.
