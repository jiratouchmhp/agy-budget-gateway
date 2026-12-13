# Pin LiteLLM OSS official nonroot image by immutable SHA256 digest in production!
# Rationale:
#   - ghcr.io/berriai/litellm-non_root:main-stable ships nonroot runtime, pre-generated
#     Prisma client, and the Google Cloud Model Armor streaming SDP masking fix.
#   - Replace with your verified SHA256 digest in Artifact Registry for prod:
#     e.g. <REGION>-docker.pkg.dev/<PROJECT>/<REPO>/litellm-non_root@sha256:<PINNED_SHA256_DIGEST>
ARG LITELLM_IMAGE=ghcr.io/berriai/litellm-non_root:main-stable
FROM ${LITELLM_IMAGE}

USER root
RUN pip install --no-cache-dir \
    "redis>=5.2.0" \
    "google-cloud-pubsub>=2.27.0" \
    "google-cloud-bigquery>=3.27.0" \
    "opentelemetry-exporter-otlp-proto-http>=1.28.0"

WORKDIR /app
COPY --chown=65532:65532 entrypoint.sh /app/entrypoint.sh
COPY --chown=65532:65532 config.yaml /app/config.yaml
COPY --chown=65532:65532 callbacks.py /app/callbacks.py
COPY --chown=65532:65532 redis_budget.lua /app/redis_budget.lua
RUN chmod 755 /app /app/entrypoint.sh && \
    chmod 644 /app/config.yaml /app/callbacks.py /app/redis_budget.lua

USER 65532:65532
ENV PORT=8080 \
    PYTHONUNBUFFERED=1 \
    PYTHONPATH=/app

EXPOSE 8080

ENTRYPOINT ["/app/entrypoint.sh"]
CMD []
