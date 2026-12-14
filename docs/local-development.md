# Local Development and Contributing

Run the application locally with SQLite or Docker Compose, execute the TypeScript and Python test suites, and navigate the repository.

## Prerequisites

- **Node.js `>= 24`** and **pnpm `>= 10`** (required for the Control Plane API, shared package, and React UI).
- **Python `>= 3.10`** (required for gateway callback and loopback helper unit tests).
- **Docker and Docker Compose** (optional; needed only for `make docker-up`).

## Option A: Fast Local Dev (SQLite + Demo Dataset)

For UI or Control Plane API development without PostgreSQL, Redis, or GCP credentials:

```bash
make setup
make dev
```

Or run directly with pnpm:

```bash
pnpm install && pnpm dev
```

`pnpm dev` builds `@agy/shared` and starts two watchers concurrently:

- Control Plane API (Fastify + `tsx watch`): `http://127.0.0.1:8080`
- Admin Console & Developer Portal (Vite + React 19): `http://127.0.0.1:5173` (proxies `/api`, `/gateway`, and `/healthz` to `:8080`)

In `NODE_ENV=development` with no `DATABASE_URL` or `REDIS_HOST`, the API uses:

- Built-in Node SQLite at `.data/control-plane.db`
- An in-memory atomic budget engine mirroring `gateway/redis_budget.lua`
- `AUTH_MODE=dev_open` (no login wall so you can switch roles in the UI)
- `SEED_MODE=demo` (synthetic organizations, users, spend history, alerts, and traces)
- `ENABLE_GATEWAY_SIMULATOR=true` (**Test Live** and the simulator run offline without Vertex AI)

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

Run both the TypeScript and Python test suites:

```bash
make test
```

Individual targets:

| Make target | Underlying command | What it runs |
| :--- | :--- | :--- |
| `make typecheck` | `pnpm typecheck` | Builds `@agy/shared` and typechecks all workspaces |
| `make build` | `pnpm typecheck && pnpm build` | Typechecks and builds `@agy/shared`, `@agy/api`, and `@agy/web` |
| `make test` | `pnpm test && pnpm test:py` | Vitest suite (`apps/api/src/tests/api.test.ts`, `apps/api/src/__tests__/productionHardening.test.ts`) plus Python tests |
| `make test-py` | `pnpm test:py` | Python `unittest` suites in `gateway/tests/test_callbacks.py` and `client/loopback_helper/tests/test_helper.py` |

## Code Layout for Contributors

| Path | Responsibility |
| :--- | :--- |
| `setup.sh` | Day-0 prerequisite check (`--doctor`) and interactive/non-interactive environment wizard |
| `packages/shared/src/` | Shared TypeScript types (`types.ts`), Zod schemas (`schemas.ts`), and canonical pricing/micro-USD math (`pricing.ts`) |
| `apps/api/src/routes/` | Fastify HTTP handlers (`auth.ts`, `oidcSso.ts`, `onboarding.ts`, `hierarchy.ts`, `identity.ts`, `models.ts`, `portal.ts`, `topups.ts`, `overview.ts`, `logs.ts`, `liveGateway.ts`, `context.ts`) |
| `apps/api/src/services/` | Core services (`budgetEngine.ts`, `bigqueryTelemetry.ts`, `idpDirectorySync.ts`, `idpAdapter.ts`, `litellmClient.ts`, `sessionAuth.ts`, `modelArmorSim.ts`) |
| `apps/api/src/db/` | SQLite (`repository.ts`) and PostgreSQL (`pgRepository.ts`) repositories, `bootstrap.ts` (`SEED_MODE=bootstrap`), and `seed.ts` (`SEED_MODE=demo`) |
| `apps/api/src/idpSyncJob.ts` | Cloud Run v2 Job entrypoint for scheduled 15-minute IdP directory sync |
| `apps/api/src/bootstrapResetJob.ts` | Cloud Run v2 Job entrypoint for scoped staging DB and Redis reset |
| `apps/web/src/pages/` | React 19 UI views (`OverviewPage`, `HierarchyPage`, `TopUpsPage`, `ModelsPage`, `IdentityPage`, `OnboardingWizardPage`, `AuditLogsPage`, `OpsSettingsPage`, `DeveloperPortalPage`, `AuthGatePage`, `SimulatorPage`) |
| `gateway/` | LiteLLM `config.yaml`, `callbacks.py` (compat, native Model Armor, hierarchical budget), `redis_budget.lua`, `entrypoint.sh`, and Python unit tests |
| `client/` | Laptop setup scripts (`setup/`), static MDM JSON (`mdm/`), and Phase 2 OIDC loopback helper (`loopback_helper/`) |
| `config/` | Neutral `starter-bootstrap.json` and four IdP templates under `config/templates/` |
| `environments/` | Tracked `example.env` and gitignored per-environment `deploy.env` and `bootstrap.json` files |
| `infra/terraform/` | Modular GCP Terraform (`networking`, `security`, `data`, `observability`, `cloud_run`, `test_vm`) |
| `infra/scripts/` | `deploy.sh`, `bootstrap_gcp.sh`, and `destroy.sh` |
| `scripts/verify.sh` | Unified 8-gate live HTTPS verification script |

### Contributor guidelines

- Keep model rates, aliases, and long-context rules identical in `packages/shared/src/pricing.ts`, `gateway/callbacks.py`, and `gateway/config.yaml`.
- Run `make build` and `make test` before opening a change.
- Never commit `environments/<env>/` (other than `environments/example.env`), `infra/terraform/terraform.tfvars`, `*.tfstate*`, `.terraform/`, or real project IDs and secrets.

## Related Guides

- [Getting Started](getting-started.md): Deploying to Google Cloud and running live verification.
- [Infrastructure and Security](infrastructure.md): GCP resource layout and enforcement internals.
