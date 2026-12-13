.PHONY: help setup dev build typecheck test test-py clean docker-up docker-down gcp-bootstrap tf-plan tf-apply

SHELL := /usr/bin/env bash
TF_DIR := infra/terraform

help:
	@echo "Antigravity Enterprise Budget & IdP Governance Platform"
	@echo ""
	@echo "Local Development:"
	@echo "  make setup          Install pnpm workspace dependencies and build @agy/shared"
	@echo "  make dev            Run Control Plane API (:8080) + Admin Web UI (:5173) locally"
	@echo "  make build          Typecheck and build all TypeScript workspaces"
	@echo "  make test           Run TypeScript workspace tests and Python gateway/helper suites"
	@echo "  make clean          Remove build outputs and local .data/ SQLite store"
	@echo ""
	@echo "Local Container Stack:"
	@echo "  make docker-up      Start PostgreSQL 16, Redis 7, LiteLLM OSS Gateway, and Control Plane"
	@echo "  make docker-down    Stop and remove local Docker Compose containers and volumes"
	@echo ""
	@echo "Google Cloud Deployment:"
	@echo "  make gcp-bootstrap  Enable GCP APIs, create Model Armor template & seed Secret Manager"
	@echo "  make tf-plan        Initialize Terraform and preview infrastructure changes"
	@echo "  make tf-apply       Initialize Terraform and apply GCP infrastructure"

setup:
	pnpm install
	pnpm --filter @agy/shared build

dev:
	pnpm dev

typecheck:
	pnpm typecheck

build:
	pnpm typecheck
	pnpm build

test:
	pnpm test
	pnpm test:py

test-py:
	pnpm test:py

clean:
	pnpm clean

docker-up:
	docker compose up --build

docker-down:
	docker compose down -v

gcp-bootstrap:
	bash infra/scripts/bootstrap_gcp.sh

tf-plan:
	terraform -chdir=$(TF_DIR) init
	terraform -chdir=$(TF_DIR) plan

tf-apply:
	terraform -chdir=$(TF_DIR) init
	terraform -chdir=$(TF_DIR) apply
