FROM node:24-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202

RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl git python3 procps util-linux iproute2 \
 && rm -rf /var/lib/apt/lists/*

# The installer fetches the newest agy by default so CI smoke builds succeed without a
# pinned CLI version. Production builds must pass --build-arg AGY_REQUIRE_PINNED_VERSION=true
# with AGY_VERSION=<exact-version> (and optionally AGY_INSTALL_SHA256=<64-hex-sha256> to
# verify install.sh before execution) so unpinned builds fail closed.
ARG AGY_VERSION=""
ARG AGY_REQUIRE_PINNED_VERSION="false"
ARG AGY_INSTALL_SHA256=""
RUN set -eu; \
    case "${AGY_REQUIRE_PINNED_VERSION}" in \
      [Tt][Rr][Uu][Ee]|1) \
        if [ -z "${AGY_VERSION}" ]; then \
          echo "ERROR: AGY_REQUIRE_PINNED_VERSION=true requires --build-arg AGY_VERSION=<version>" >&2; \
          exit 1; \
        fi; \
        ;; \
      [Ff][Aa][Ll][Ss][Ee]|0|"") ;; \
      *) \
        echo "ERROR: Invalid AGY_REQUIRE_PINNED_VERSION='${AGY_REQUIRE_PINNED_VERSION}' (expected true or false)" >&2; \
        exit 1; \
        ;; \
    esac; \
    curl -fsSL https://antigravity.google/cli/install.sh -o /tmp/install.sh; \
    if [ -n "${AGY_INSTALL_SHA256}" ]; then \
      EXPECTED_SHA="$(printf '%s' "${AGY_INSTALL_SHA256}" | tr '[:upper:]' '[:lower:]' | tr -d '[:space:]')"; \
      printf '%s' "${EXPECTED_SHA}" | grep -Eq '^[0-9a-f]{64}$'; \
      printf '%s  /tmp/install.sh\n' "${EXPECTED_SHA}" | sha256sum -c -; \
    fi; \
    bash /tmp/install.sh -d /opt/agy; \
    chmod 755 /opt/agy /opt/agy/agy; \
    rm -rf /tmp/install.sh /root/.gemini; \
    HOME=/tmp/agy-home /opt/agy/agy --version | tail -n 1 | tr -d '[:space:]' > /opt/agy/VERSION; \
    rm -rf /tmp/agy-home /root/.cache; \
    test -s /opt/agy/VERSION; \
    if [ -n "${AGY_VERSION}" ] && [ "$(cat /opt/agy/VERSION)" != "${AGY_VERSION}" ]; then \
      echo "ERROR: agy is $(cat /opt/agy/VERSION), expected ${AGY_VERSION}" >&2; \
      exit 1; \
    fi

# No home folders: each attempt gets fresh ones.
RUN useradd -u 10001 -M agent && useradd -u 10002 -M tester

# Readable by the sandboxed users. Everything else of ours is root only.
COPY --chown=root:root child.mjs python_tests.py test_guard.mjs /opt/eval-child/
COPY --chown=root:root run.mjs /app/
COPY --chown=root:root lib /app/lib
RUN chown -R root:root /opt/agy /opt/eval-child /app \
 && chmod 755 /opt/eval-child \
 && chmod 644 /opt/eval-child/* \
 && chmod -R go-rwx /app

ENTRYPOINT ["node", "/app/run.mjs"]
