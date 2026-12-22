.PHONY: help doctor init deploy verify verify-prod destroy setup dev start-local demo-local build typecheck test check-web-text test-py test-vsix test-go test-all docker-up docker-down clean

SHELL := /usr/bin/env bash
ENV ?= pilot
ENV_FILE := environments/$(ENV)/deploy.env
VERIFY_ARGS ?=

help:
	@echo "Antigravity Enterprise Budget Gateway"
	@echo ""
	@echo "GCP Setup & Lifecycle (override with ENV=staging|prod):"
	@echo "  make doctor            Check local prerequisites (gcloud, terraform, python3, openssl)"
	@echo "  make init              Run interactive setup wizard to create environments/<env>/"
	@echo "  make deploy ENV=pilot       Deploy stack to GCP using environments/\$$(ENV)/deploy.env"
	@echo "  make verify ENV=pilot       Run live 8-gate E2E verification against deployed stack"
	@echo "  make verify-prod ENV=prod   Run read-only --prod-safe verification (safe after closing Phase 1)"
	@echo "  make destroy ENV=pilot      Tear down Terraform-managed agy-* resources safely"
	@echo ""
	@echo "Local Development, Demo & Testing:"
	@echo "  make setup             Install pnpm workspace dependencies and build @agy/shared"
	@echo "  make dev               Run Control Plane API (:8080) + Admin Web UI (:5173) locally"
	@echo "  make start-local       Launch clean local starter (zero mock data, ready admin login)"
	@echo "  make demo-local        Launch 2-minute zero-GCP local demo with seeded Acme Global Financial data"
	@echo "  make build             Typecheck and build all TypeScript workspaces"
	@echo "  make typecheck         Run TypeScript typecheck across all workspaces"
	@echo "  make test              Run TypeScript (Vitest) and Python test suites"
	@echo "  make test-all          Run all 4 test suites (TypeScript, Python, VS Code VSIX, Go CLI -race)"
	@echo "  make test-py           Run Python gateway and loopback helper unit tests"
	@echo "  make test-vsix         Run Antigravity IDE extension (agy-connect.vsix) unit tests"
	@echo "  make test-go           Run Go agy-connect CLI tests with race detector"
	@echo "  make docker-up         Start local Postgres, Redis, LiteLLM Gateway, and Control Plane"
	@echo "  make docker-down       Stop and remove local Docker Compose containers and volumes"
	@echo "  make clean             Remove build outputs and local .data/ SQLite store"

doctor:
	@bash setup.sh --doctor

init:
	@bash setup.sh

deploy:
	@if [ ! -f "$(ENV_FILE)" ]; then \
		echo "ERROR: Environment config '$(ENV_FILE)' not found." >&2; \
		echo "Run 'make init' (or copy environments/example.env to $(ENV_FILE)) first." >&2; \
		exit 1; \
	fi
	bash infra/scripts/deploy.sh --config "$(ENV_FILE)"

verify:
	@if [ ! -f "$(ENV_FILE)" ]; then \
		echo "ERROR: Environment config '$(ENV_FILE)' not found." >&2; \
		echo "Run 'make init' (or run bash scripts/verify.sh --project <ID> --env $(ENV)) first." >&2; \
		exit 1; \
	fi
	bash scripts/verify.sh --config "$(ENV_FILE)" $(VERIFY_ARGS)

verify-prod:
	@if [ ! -f "$(ENV_FILE)" ]; then \
		echo "ERROR: Environment config '$(ENV_FILE)' not found." >&2; \
		echo "Run 'make init' (or run bash scripts/verify.sh --project <ID> --env $(ENV) --prod-safe) first." >&2; \
		exit 1; \
	fi
	bash scripts/verify.sh --config "$(ENV_FILE)" --prod-safe $(VERIFY_ARGS)

destroy:
	@if [ ! -f "$(ENV_FILE)" ]; then \
		echo "ERROR: Environment config '$(ENV_FILE)' not found." >&2; \
		echo "Run 'bash infra/scripts/destroy.sh --project <ID> --env $(ENV)' or create $(ENV_FILE) first." >&2; \
		exit 1; \
	fi
	bash infra/scripts/destroy.sh --config "$(ENV_FILE)"

setup:
	pnpm install
	pnpm --filter @agy/shared build

dev:
	pnpm dev

start-local:
	@if [ ! -d node_modules ]; then \
		echo "Installing workspace dependencies..."; \
		COREPACK_ENABLE_AUTO_PIN=0 COREPACK_ENABLE_DOWNLOAD_PROMPT=0 pnpm install; \
	fi
	@echo ""
	@echo "=================================================================="
	@echo "  Antigravity Enterprise Budget Gateway - Clean Local Starter"
	@echo "  Admin Console: http://localhost:5173"
	@echo "  My Workspace:  http://localhost:5173/?mode=portal"
	@echo "  API Health:    http://localhost:8080/healthz"
	@echo "  Admin Login:   admin@local.dev / local-admin-password-change-me"
	@echo "  Seed Mode:     bootstrap (zero mock data, direct admin console)"
	@echo "  Tip: Run 'make clean' to reset the local SQLite database."
	@echo "=================================================================="
	@echo ""
	AUTH_MODE=local_pilot SEED_MODE=bootstrap BOOTSTRAP_SKIP_WIZARD=true BOOTSTRAP_ADMIN_EMAIL=admin@local.dev BOOTSTRAP_ADMIN_PASSWORD=local-admin-password-change-me COREPACK_ENABLE_AUTO_PIN=0 COREPACK_ENABLE_DOWNLOAD_PROMPT=0 pnpm dev

demo-local:
	@if [ ! -d node_modules ]; then \
		echo "Installing workspace dependencies..."; \
		COREPACK_ENABLE_AUTO_PIN=0 COREPACK_ENABLE_DOWNLOAD_PROMPT=0 pnpm install; \
	fi
	@echo ""
	@echo "=================================================================="
	@echo "  Antigravity Enterprise Budget Gateway — Local Seeded Demo"
	@echo "  Admin Console: http://localhost:5173"
	@echo "  My Workspace:  http://localhost:5173/?mode=portal"
	@echo "  API Health:    http://localhost:8080/healthz"
	@echo "  Auth Mode:     dev_open (Acme Global Financial seeded dataset)"
	@echo "  Tip: Run 'make clean' to reset the local SQLite demo database."
	@echo "=================================================================="
	@echo ""
	AUTH_MODE=dev_open SEED_MODE=demo ENABLE_GATEWAY_SIMULATOR=true COREPACK_ENABLE_AUTO_PIN=0 COREPACK_ENABLE_DOWNLOAD_PROMPT=0 pnpm dev

typecheck:
	pnpm typecheck

build:
	pnpm typecheck
	pnpm build

test:
	pnpm test
	node scripts/check-web-text.mjs
	pnpm test:py

check-web-text:
	node scripts/check-web-text.mjs

test-py:
	pnpm test:py

test-vsix:
	cd client/agy-connect-vscode && node --test test/extension.test.mjs

test-go:
	cd client/agy-connect && go test -race ./...

test-all: test test-vsix test-go

docker-up:
	docker compose up --build

docker-down:
	docker compose down -v

clean:
	pnpm clean
