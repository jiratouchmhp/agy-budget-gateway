# Pin LiteLLM OSS official non-root image by immutable SHA256 digest in production.
# Rationale:
#   - ghcr.io/berriai/litellm:main-stable is the active consolidated non-root image
#     (native UID 65532:65532 with pre-baked /opt/prisma offline CLI/engines and
#     Wolfi runtime using /app/.venv).
#   - Mirror to Artifact Registry for regulated or air-gapped production deployments:
#     e.g. <REGION>-docker.pkg.dev/<PROJECT>/<REPO>/litellm@sha256:<PINNED_SHA256_DIGEST>
ARG LITELLM_IMAGE=ghcr.io/berriai/litellm:main-stable@sha256:3da50b8ad7c69c7188b1da1bde3c42f0b60d87abdf4d931a374e916dfc041c31
FROM ${LITELLM_IMAGE}

USER root
# The Wolfi runtime stage ships /app/.venv without pip/uv; borrow digest-pinned uv temporarily
# to install gateway callback dependencies directly into /app/.venv/bin/python.
# NOTE: A hash-locked gateway/requirements.lock (--generate-hashes / --require-hashes) should
# be regenerated via `uv pip compile` against this pinned LiteLLM image's `/app/.venv` inside
# a Docker environment (older PR #11 predates redis==8.1.0 and this base image digest).
COPY --from=ghcr.io/astral-sh/uv:0.9.26@sha256:9a23023be68b2ed09750ae636228e903a54a05ea56ed03a934d00fe9fbeded4b /uv /usr/local/bin/uv
RUN uv pip install --python /app/.venv/bin/python --no-cache \
    "redis==8.1.0" \
    "cryptography>=43.0.0" \
    "google-cloud-pubsub>=2.27.0" \
    "google-cloud-bigquery>=3.27.0" \
    "google-auth>=2.35.0" \
    "httpx>=0.27.0" \
    "opentelemetry-exporter-otlp-proto-http>=1.28.0" && \
    rm -f /usr/local/bin/uv && \
    chown -R root:root /app/.venv && \
    chmod -R u=rwX,go=rX /app/.venv && \
    /app/.venv/bin/python -c "import redis.asyncio, cryptography.x509, google.cloud.pubsub_v1, google.cloud.bigquery, google.auth, httpx, opentelemetry.exporter.otlp.proto.http, opentelemetry.proto.collector.logs.v1.logs_service_pb2"

WORKDIR /app
# Keep all runtime code and config owned by root:root (read-only to UID 65532:65532).
# Only dedicated scratch/cache directories under /tmp are writable at runtime.
COPY --chown=root:root entrypoint.sh /app/entrypoint.sh
COPY --chown=root:root config.yaml /app/config.yaml
COPY --chown=root:root callbacks.py /app/callbacks.py
COPY --chown=root:root custom_auth.py /app/custom_auth.py
COPY --chown=root:root otel_ingest.py /app/otel_ingest.py
COPY --chown=root:root redis_budget.lua /app/redis_budget.lua
RUN chown root:root /app && \
    chmod 755 /app /app/entrypoint.sh && \
    chmod 644 /app/config.yaml /app/callbacks.py /app/custom_auth.py /app/otel_ingest.py /app/redis_budget.lua && \
    mkdir -p /tmp/.cache /tmp/litellm && \
    chown 65532:65532 /tmp/.cache /tmp/litellm && \
    chmod 700 /tmp/.cache /tmp/litellm

USER 65532:65532
ENV PORT=8080 \
    HOME=/tmp \
    TMPDIR=/tmp \
    XDG_CACHE_HOME=/tmp/.cache \
    PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PYTHONPATH=/app \
    NO_DOCS=True \
    DISABLE_ADMIN_UI=True \
    PATH="/app/.venv/bin:${PATH}"

EXPOSE 8080

# Use the bundled Python stdlib instead of curl/wget (not guaranteed on Wolfi runtime).
HEALTHCHECK --interval=15s --timeout=5s --start-period=30s --retries=5 \
  CMD ["/app/.venv/bin/python", "-c", "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8080/health/liveliness', timeout=4)"]

ENTRYPOINT ["/app/entrypoint.sh"]
CMD []
