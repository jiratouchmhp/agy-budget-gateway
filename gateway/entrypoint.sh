#!/usr/bin/env bash
set -euo pipefail

if [[ -d "/app/.venv/bin" ]]; then
  export PATH="/app/.venv/bin:${PATH}"
fi

# Build DATABASE_URL safely from PG* env vars when DATABASE_URL is not already set.
if [[ -z "${DATABASE_URL:-}" && -n "${PGHOST:-}" ]]; then
  DATABASE_URL="$(python3 -c '
import os, urllib.parse

user = urllib.parse.quote(os.environ.get("PGUSER") or "agy", safe="")
password = urllib.parse.quote(os.environ.get("PGPASSWORD", ""), safe="")
host = os.environ["PGHOST"]
port = os.environ.get("PGPORT") or "5432"
database = urllib.parse.quote(os.environ.get("PGDATABASE") or "litellm", safe="")
sslmode = urllib.parse.quote(os.environ.get("PGSSLMODE") or "require", safe="")
auth = f"{user}:{password}" if password else user

if host.startswith("/"):
    q_host = urllib.parse.quote(host, safe="")
    print(f"postgresql://{auth}@/{database}?host={q_host}&sslmode={sslmode}")
else:
    print(f"postgresql://{auth}@{host}:{port}/{database}?sslmode={sslmode}")
')"
  export DATABASE_URL
fi

# Materialize inline Memorystore Redis TLS CA certificate (expanding literal \n if single-line).
# Export BOTH REDIS_CA_CERT_PATH (used by callbacks.py) and REDIS_SSL_CA_CERTS /
# REDIS_SSL_CERT_REQS (read by LiteLLM's internal _redis.py TLS client).
if [[ -n "${REDIS_CA_CERT:-}" ]]; then
  (
    umask 077
    python3 -c '
import os

raw = os.environ["REDIS_CA_CERT"].replace("\\r\\n", "\n").replace("\\n", "\n")
with open("/tmp/redis-ca.pem", "w", encoding="utf-8") as fh:
    fh.write(raw)
    if not raw.endswith("\n"):
        fh.write("\n")
'
  )
  chmod 600 /tmp/redis-ca.pem
  export REDIS_CA_CERT_PATH="/tmp/redis-ca.pem"
  export REDIS_SSL_CA_CERTS="/tmp/redis-ca.pem"
  export REDIS_SSL_CERT_REQS="${REDIS_SSL_CERT_REQS:-required}"
elif [[ -n "${REDIS_CA_CERT_PATH:-}" && -z "${REDIS_SSL_CA_CERTS:-}" ]]; then
  export REDIS_SSL_CA_CERTS="${REDIS_CA_CERT_PATH}"
  export REDIS_SSL_CERT_REQS="${REDIS_SSL_CERT_REQS:-required}"
fi

# Default Model Armor guardrail region to GCP_REGION when set (no hardcoded regional fallback).
export MODEL_ARMOR_LOCATION="${MODEL_ARMOR_LOCATION:-${GCP_REGION:-}}"
# Default Vertex AI model location when VERTEX_DEFAULT_LOCATION is not explicitly configured.
export VERTEX_DEFAULT_LOCATION="${VERTEX_DEFAULT_LOCATION:-global}"

# Single-process idempotent Prisma schema pre-flight before spawning multi-worker
# LiteLLM processes (avoids cold-start schema race conditions across workers).
if [[ -n "${DATABASE_URL:-}" && "${DISABLE_SCHEMA_UPDATE:-false}" != "true" ]]; then
  echo "[entrypoint] Running single-process LiteLLM Prisma schema pre-flight..." >&2
  DISABLE_SCHEMA_UPDATE=false litellm --config /app/config.yaml --skip_server_startup
  export DISABLE_SCHEMA_UPDATE="true"
fi

exec litellm --config /app/config.yaml --port "${PORT:-8080}" --num_workers "${LITELLM_WORKERS:-2}" "$@"
