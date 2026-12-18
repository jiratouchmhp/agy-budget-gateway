# Local Development and Contributing

Run the application locally with SQLite or Docker Compose, execute all four test suites (TypeScript, Python, VS Code extension, and Go), and navigate the repository.

## Prerequisites

- **Node.js `>= 24`** and **pnpm `>= 10`** (required for the Control Plane API, shared package, React UI, and VS Code extension tests).
- **Python `>= 3.10`** (required for gateway callback and loopback helper unit tests).
- **Go `>= 1.24`** (required for building `client/agy-connect` and running `make test-go` / `make test-all`).
- **Docker and Docker Compose** (optional; needed only for `make docker-up`).

## Option A: Fast Local Demo and Dev (SQLite + Seeded Dataset)

For a 1-command local demo with zero PostgreSQL, Redis, or GCP setup, run:

```bash
make demo-local
```

`make demo-local` installs workspace dependencies if `node_modules` is missing, builds `@agy/shared`, and launches both watchers with `AUTH_MODE=dev_open SEED_MODE=demo ENABLE_GATEWAY_SIMULATOR=true`:

- Control Plane API (Fastify + `tsx watch`): `http://localhost:8080` (`http://localhost:8080/healthz`)
- Admin Console (Vite + React 19): `http://localhost:5173` (proxies `/api`, `/gateway`, and `/healthz` to `:8080`)
- **My Workspace** (Portal): `http://localhost:5173/?mode=portal`

For day-to-day engineering iteration (or when passing custom environment variables), install dependencies once and start the dev watchers with `make dev`:

```bash
make setup
make dev
```

Or run directly with pnpm:

```bash
pnpm install && pnpm dev
```

In `NODE_ENV=development` with no `DATABASE_URL` or `REDIS_HOST`, the API uses:

- Built-in Node SQLite at `.data/control-plane.db`
- An in-memory atomic budget engine mirroring `gateway/redis_budget.lua`
- `AUTH_MODE=dev_open` (no login wall so you can switch roles in the UI)
- `SEED_MODE=demo` (seeded **Acme Global Financial** organization, BUs, teams, users, spend history, alerts, and traces)
- `ENABLE_GATEWAY_SIMULATOR=true` (**Gateway → Test Console** and **Dashboard → What-If Simulator** run offline without Vertex AI)

Reset build outputs and the local `.data/` SQLite database:

```bash
make clean
```

## Option B: Full Local Stack (`make docker-up`)

To run PostgreSQL, Redis, LiteLLM Gateway, and the production Control Plane container together:

```bash
make docker-up
```

`docker-compose.yml` builds and starts four containers:

| Service | Port | Notes |
| :--- | :--- | :--- |
| `postgres` | `5432` | `postgres:16-alpine`; initializes `agy_control_plane` from `db/schema.sql` |
| `redis` | `6379` | `redis:7-alpine` with AOF persistence and password auth |
| `gateway` | `4000` | LiteLLM proxy (`./gateway/Dockerfile`); `MODEL_ARMOR_ENABLED=false` by default |
| `control-plane` | `8080` | Unified API + compiled React UI (`apps/api/Dockerfile`); runs with `AUTH_MODE=local_pilot`, `IDP_PROVIDER=standalone_local`, and `SEED_MODE=bootstrap` |

Open `http://localhost:8080` and sign in with the local bootstrap credentials from `docker-compose.yml`:

- Email: `admin@local.dev`
- Password: `local-admin-password-change-me` (override via `BOOTSTRAP_ADMIN_PASSWORD`)

To test real Vertex AI or Model Armor calls from the Docker Gateway, set `GCP_PROJECT_ID`, `GCP_REGION`, and `MODEL_ARMOR_ENABLED=true`, and mount your ADC credentials file into the `gateway` container.

Stop containers and remove local PostgreSQL and Redis volumes:

```bash
make docker-down
```

## Running Tests and Builds

Run all four test suites (TypeScript Vitest, Python `unittest`, VS Code extension `node --test`, and Go `go test -race`):

```bash
make test-all
```

Individual targets:

| Make target | Underlying command | What it runs |
| :--- | :--- | :--- |
| `make typecheck` | `pnpm typecheck` | Builds `@agy/shared` and typechecks all TypeScript workspaces |
| `make build` | `pnpm typecheck && pnpm build` | Typechecks and builds `@agy/shared`, `@agy/api`, and `@agy/web` |
| `make test-all` | `make test && make test-vsix && make test-go` | Runs all 4 suites: Vitest, Python `unittest`, VSIX `node --test`, and Go `go test -race` |
| `make test` | `pnpm test && pnpm test:py` | Vitest suites (`apps/api/src/tests/` and `apps/api/src/__tests__/`) plus Python tests |
| `make test-py` | `pnpm test:py` | Python `unittest` suites in `gateway/tests/` and `client/loopback_helper/tests/` |
| `make test-vsix` | `cd client/agy-connect-vscode && node --test test/extension.test.mjs` | VS Code / Antigravity IDE extension (`agy-connect.vsix` v1.1.0) unit tests |
| `make test-go` | `cd client/agy-connect && go test -race ./...` | Go `agy-connect` CLI (v1.1.0) DPoP broker, keychain, URI handler, and usage monitor tests |

## Code Layout for Contributors

| Path | Responsibility |
| :--- | :--- |
| `setup.sh` | Day-0 prerequisite check (`--doctor`) and interactive/non-interactive environment wizard |
| `packages/shared/src/` | Shared TypeScript types (`types.ts`), Zod schemas (`schemas.ts`), canonical pricing/micro-USD math (`pricing.ts`), FinOps engine (`finopsEngine.ts`), and tool analytics (`toolAnalyticsEngine.ts`) |
| `apps/api/src/routes/` | Fastify HTTP handlers (`analytics.ts`, `auth.ts`, `broker.ts`, `context.ts`, `finops.ts`, `hierarchy.ts`, `identity.ts`, `liveGateway.ts`, `logs.ts`, `models.ts`, `oidcSso.ts`, `onboarding.ts`, `overview.ts`, `partnerAuth.ts`, `portal.ts`, `setup.ts`, `tools.ts`, `topups.ts`) |
| `apps/api/src/services/` | Core services (`bigqueryTelemetry.ts`, `brokerCrypto.ts`, `budgetEngine.ts`, `cloudTraceClient.ts`, `idpAdapter.ts`, `idpDirectorySync.ts`, `idpLiveTest.ts`, `litellmClient.ts`, `modelArmorSim.ts`, `modelOnboardingService.ts`, `multiIdpUserResolver.ts`, `personalUsageService.ts`, `rateLimiter.ts`, `sessionAuth.ts`, `telemetryAggregator.ts`) |
| `apps/api/src/db/` | SQLite (`repository.ts`) and PostgreSQL (`pgRepository.ts`) repositories, `bootstrap.ts` (`SEED_MODE=bootstrap`), and `seed.ts` (`SEED_MODE=demo`) |
| `apps/api/src/idpSyncJob.ts` | Cloud Run v2 Job entrypoint for scheduled 15-minute IdP directory sync |
| `apps/api/src/bootstrapResetJob.ts` | Cloud Run v2 Job entrypoint for scoped staging DB and Redis reset |
| `apps/web/src/pages/` | React 19 UI workspaces (`DashboardPage`, `BudgetsWorkspace`, `GatewayWorkspace`, `AccessWorkspace`, `DeveloperPortalPage`) and supporting views (`OnboardingWizardPage`, `AuthGatePage`, `ModelsPage`, `SimulatorPage`, `SystemHealthPage`, `OpsSettingsPage`, `IdentityPage`, `ActiveKeysPage`, `AuditLogsPage`, `TopUpsPage`) |
| `gateway/` | LiteLLM `config.yaml`, `callbacks.py` (compat, native Model Armor, hierarchical budget), `custom_auth.py` (DPoP & broker auth), `otel_ingest.py`, `redis_budget.lua`, `entrypoint.sh`, and Python unit tests (`tests/`) |
| `client/` | Zero-key-exposure Go CLI v1.1.0 (`agy-connect/`), VS Code / Antigravity IDE extension v1.1.0 (`agy-connect-vscode/`), enterprise MDM profiles for Jamf/Intune/Linux (`mdm/`), Phase 1 laptop setup scripts (`setup/`), and legacy Phase 2 Python loopback helper (`loopback_helper/`) |
| `packaging/` | Native client installer specs and build scripts: macOS `.pkg` (`macos/`), Windows `.msi` (`windows/`), Linux `.deb`/`.rpm` (`linux/`), Homebrew formula (`homebrew/`), and WinGet manifest (`winget/`) |
| `config/` | Neutral `starter-bootstrap.json` and four IdP templates under `config/templates/` |
| `environments/` | Tracked `example.env` and gitignored per-environment `deploy.env` and `bootstrap.json` files |
| `infra/terraform/` | Modular GCP Terraform (`networking`, `security`, `data`, `observability`, `cloud_run`, `test_vm`) |
| `infra/scripts/` | `deploy.sh`, `bootstrap_gcp.sh`, and `destroy.sh` |
| `scripts/verify.sh` | Unified 8-gate live HTTPS verification script |

### Contributor guidelines

- Keep model rates, aliases, and long-context rules identical in `packages/shared/src/pricing.ts`, `gateway/callbacks.py`, and `gateway/config.yaml`.
- Run `make build` and `make test-all` before opening a change.
- Never commit `environments/<env>/` (other than `environments/example.env`), `infra/terraform/terraform.tfvars`, `*.tfstate*`, `.terraform/`, or real project IDs and secrets.

## Related Guides

- [Demo Guide](../DEMOGUIDE.md): 2-minute zero-GCP local demo and live walkthrough script.
- [Contributing](../CONTRIBUTING.md): PR checklist, four-language test expectations, and engineering conventions.
- [Getting Started](getting-started.md): Deploying to Google Cloud and running live verification.
- [Infrastructure and Security](infrastructure.md): GCP resource layout and enforcement internals.
