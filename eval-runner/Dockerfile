FROM node:24-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl git python3 procps util-linux iproute2 \
 && rm -rf /var/lib/apt/lists/*

# The installer always fetches the newest agy. Set AGY_VERSION to fail the build when that
# is not the version you expect.
ARG AGY_VERSION=""
RUN curl -fsSL https://antigravity.google/cli/install.sh -o /tmp/install.sh \
 && bash /tmp/install.sh -d /opt/agy \
 && chmod 755 /opt/agy /opt/agy/agy \
 && rm -rf /tmp/install.sh /root/.gemini \
 && HOME=/tmp/agy-home /opt/agy/agy --version | tail -n 1 | tr -d '[:space:]' > /opt/agy/VERSION \
 && rm -rf /tmp/agy-home /root/.cache \
 && test -s /opt/agy/VERSION \
 && if [ -n "$AGY_VERSION" ] && [ "$(cat /opt/agy/VERSION)" != "$AGY_VERSION" ]; then \
      echo "agy is $(cat /opt/agy/VERSION), expected $AGY_VERSION" >&2; exit 1; \
    fi

# No home folders: each attempt gets fresh ones.
RUN useradd -u 10001 -M agent && useradd -u 10002 -M tester

# Readable by the sandboxed users. Everything else of ours is root only.
COPY child.mjs python_tests.py test_guard.mjs /opt/eval-child/
COPY run.mjs /app/
COPY lib /app/lib
RUN chmod 755 /opt/eval-child && chmod 644 /opt/eval-child/* && chmod -R go-rwx /app

ENTRYPOINT ["node", "/app/run.mjs"]
