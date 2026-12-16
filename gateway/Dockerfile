# Pin LiteLLM OSS official non-root image by immutable SHA256 digest in production!
# Rationale:
#   - ghcr.io/berriai/litellm:main-stable is the active consolidated non-root image
#     (native UID 65532:65532 with pre-baked /opt/prisma offline CLI/engines and
#     Wolfi runtime using /app/.venv).
#   - Replace with your verified SHA256 digest in Artifact Registry for prod:
#     e.g. <REGION>-docker.pkg.dev/<PROJECT>/<REPO>/litellm@sha256:<PINNED_SHA256_DIGEST>
ARG LITELLM_IMAGE=ghcr.io/berriai/litellm:main-stable
FROM ${LITELLM_IMAGE}

USER root
# The Wolfi runtime stage ships /app/.venv without pip/uv; borrow uv temporarily
# to install gateway callback dependencies directly into /app/.venv/bin/python.
COPY --from=ghcr.io/astral-sh/uv:0.9.26 /uv /usr/local/bin/uv
RUN uv pip install --python /app/.venv/bin/python --no-cache \
    "redis>=5.2.0" \
    "cryptography>=43.0.0" \
    "google-cloud-pubsub>=2.27.0" \
    "google-cloud-bigquery>=3.27.0" \
    "google-auth>=2.35.0" \
    "httpx>=0.27.0" \
    "opentelemetry-exporter-otlp-proto-http>=1.28.0" && \
    rm -f /usr/local/bin/uv && \
    chown -R 65532:0 /app/.venv && \
    /app/.venv/bin/python -c "import redis.asyncio, cryptography.x509, google.cloud.pubsub_v1, google.cloud.bigquery, google.auth, httpx, opentelemetry.exporter.otlp.proto.http, opentelemetry.proto.collector.logs.v1.logs_service_pb2"

WORKDIR /app
COPY --chown=65532:65532 entrypoint.sh /app/entrypoint.sh
COPY --chown=65532:65532 config.yaml /app/config.yaml
COPY --chown=65532:65532 callbacks.py /app/callbacks.py
COPY --chown=65532:65532 custom_auth.py /app/custom_auth.py
COPY --chown=65532:65532 otel_ingest.py /app/otel_ingest.py
COPY --chown=65532:65532 redis_budget.lua /app/redis_budget.lua
RUN chmod 755 /app /app/entrypoint.sh && \
    chmod 644 /app/config.yaml /app/callbacks.py /app/custom_auth.py /app/otel_ingest.py /app/redis_budget.lua

USER 65532:65532
ENV PORT=8080 \
    PYTHONUNBUFFERED=1 \
    PYTHONPATH=/app \
    NO_DOCS=True \
    DISABLE_ADMIN_UI=True \
    PATH="/app/.venv/bin:${PATH}"

EXPOSE 8080

ENTRYPOINT ["/app/entrypoint.sh"]
CMD []
