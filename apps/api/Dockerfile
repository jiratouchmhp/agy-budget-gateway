# Multi-stage nonroot Cloud Run Dockerfile for AI Enterprise Gateway Control Plane & Admin UI
# Build from monorepo root: docker build -f apps/api/Dockerfile -t agy-control-plane .

# -----------------------------------------------------------------------------
# Stage 1: Cross-compile Zero-Dependency Pure-Go `agy-connect` CLI (6 targets)
# -----------------------------------------------------------------------------
FROM golang:1.25-alpine@sha256:1ae0735f00daffa3aaf1363a5184c0d2dc55c78e3db4ec70241cdac97bf84b59 AS agy-connect-builder
WORKDIR /src/client/agy-connect

ARG AGY_CONNECT_VERSION=2.0.0
ARG PINNED_BROKER_HOSTS=""
ARG AGY_UPDATE_SIGNING_PUBLIC_KEY_B64=""

COPY client/agy-connect/ ./

RUN set -eux; \
    mkdir -p /out; \
    LDFLAGS="-s -w -X main.Version=${AGY_CONNECT_VERSION}"; \
    if [ -n "${PINNED_BROKER_HOSTS}" ]; then \
      LDFLAGS="${LDFLAGS} -X main.PinnedBrokerHosts=${PINNED_BROKER_HOSTS}"; \
    fi; \
    if [ -n "${AGY_UPDATE_SIGNING_PUBLIC_KEY_B64}" ]; then \
      AGY_UPDATE_SIGNING_PUBLIC_KEY_B64="$(printf '%s' "${AGY_UPDATE_SIGNING_PUBLIC_KEY_B64}" | tr -d '[:space:]')"; \
      if [ -n "${AGY_UPDATE_SIGNING_PUBLIC_KEY_B64}" ]; then \
        printf '%s' "${AGY_UPDATE_SIGNING_PUBLIC_KEY_B64}" | grep -Eq '^[A-Za-z0-9+/=]{40,88}$'; \
        LDFLAGS="${LDFLAGS} -X main.PinnedUpdateSigningPublicKeyB64=${AGY_UPDATE_SIGNING_PUBLIC_KEY_B64}"; \
      fi; \
    fi; \
    CGO_ENABLED=0 GOOS=darwin  GOARCH=arm64 go build -trimpath -ldflags "${LDFLAGS}" -o /out/agy-connect-darwin-arm64 .; \
    CGO_ENABLED=0 GOOS=darwin  GOARCH=amd64 go build -trimpath -ldflags "${LDFLAGS}" -o /out/agy-connect-darwin-amd64 .; \
    CGO_ENABLED=0 GOOS=linux   GOARCH=amd64 go build -trimpath -ldflags "${LDFLAGS}" -o /out/agy-connect-linux-amd64 .; \
    CGO_ENABLED=0 GOOS=linux   GOARCH=arm64 go build -trimpath -ldflags "${LDFLAGS}" -o /out/agy-connect-linux-arm64 .; \
    CGO_ENABLED=0 GOOS=windows GOARCH=amd64 go build -trimpath -ldflags "${LDFLAGS}" -o /out/agy-connect-windows-amd64.exe .; \
    CGO_ENABLED=0 GOOS=windows GOARCH=arm64 go build -trimpath -ldflags "${LDFLAGS}" -o /out/agy-connect-windows-arm64.exe .; \
    cd /out && sha256sum \
      agy-connect-darwin-arm64 \
      agy-connect-darwin-amd64 \
      agy-connect-linux-amd64 \
      agy-connect-linux-arm64 \
      agy-connect-windows-amd64.exe \
      agy-connect-windows-arm64.exe \
      > /out/SHA256SUMS

# -----------------------------------------------------------------------------
# Stage 2: Build Node/TypeScript Control Plane API, Web UI & Citizen Artifacts
# -----------------------------------------------------------------------------
FROM node:24-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202 AS builder
WORKDIR /workspace

ARG AGY_CONNECT_VERSION=2.0.0
ARG AGY_UPDATE_SIGNING_PUBLIC_KEY_B64=""

ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable && corepack prepare pnpm@10.6.5 --activate

# Copy workspace manifests first for layer caching
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/tsconfig.json ./packages/shared/
COPY apps/api/package.json apps/api/tsconfig.json apps/api/tsconfig.build.json ./apps/api/
COPY apps/web/package.json ./apps/web/

# Install exact locked dependencies from public registry with --frozen-lockfile
RUN pnpm install --frozen-lockfile

# Copy source trees
COPY packages/shared/src ./packages/shared/src
COPY apps/api/src ./apps/api/src
COPY apps/web ./apps/web
COPY config ./config
COPY gateway/redis_budget.lua ./gateway/redis_budget.lua

# Build shared contracts, backend API, and frontend SPA
RUN pnpm --filter @agy/shared build \
 && pnpm --filter @agy/api build \
 && pnpm --filter @agy/web build

# Prune devDependencies for minimal runtime layer
RUN pnpm prune --prod

# Package zero-dependency IDE extension (.vsix) and Linux native installers (.deb / .rpm)
# alongside the 6 cross-compiled Go binaries from Stage 1, and recompute unified SHA256SUMS.
COPY client/agy-connect-vscode ./client/agy-connect-vscode
COPY packaging/linux ./packaging/linux
COPY --from=agy-connect-builder /out/ /client-downloads/

RUN set -eux; \
    AGY_UPDATE_SIGNING_PUBLIC_KEY_B64="${AGY_UPDATE_SIGNING_PUBLIC_KEY_B64}" \
      node client/agy-connect-vscode/scripts/build_vsix.mjs \
        --out /client-downloads/agy-connect.vsix; \
    node packaging/linux/build_linux_pkgs.mjs \
      --binary /client-downloads/agy-connect-linux-amd64 \
      --arch amd64 \
      --version "${AGY_CONNECT_VERSION}" \
      --out-dir /client-downloads; \
    node packaging/linux/build_linux_pkgs.mjs \
      --binary /client-downloads/agy-connect-linux-arm64 \
      --arch arm64 \
      --version "${AGY_CONNECT_VERSION}" \
      --out-dir /client-downloads; \
    cd /client-downloads && sha256sum \
      agy-connect-darwin-arm64 \
      agy-connect-darwin-amd64 \
      agy-connect-linux-amd64 \
      agy-connect-linux-arm64 \
      agy-connect-windows-amd64.exe \
      agy-connect-windows-arm64.exe \
      agy-connect.vsix \
      agy-connect-linux-amd64.deb \
      agy-connect-linux-arm64.deb \
      agy-connect-linux-amd64.rpm \
      agy-connect-linux-arm64.rpm \
      > /client-downloads/SHA256SUMS

# -----------------------------------------------------------------------------
# Production Runtime Stage (Nonroot UID 1000 `node` user)
# -----------------------------------------------------------------------------
FROM node:24-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202 AS runtime
WORKDIR /app

ENV NODE_ENV=production \
    PORT=8080 \
    HOST=0.0.0.0 \
    HOME=/tmp \
    WEB_DIST_DIR=/app/apps/web/dist \
    BOOTSTRAP_CONFIG_PATH=/app/config/starter-bootstrap.json \
    REDIS_LUA_PATH=/app/gateway/redis_budget.lua \
    SQLITE_PATH=/tmp/agy-control-plane.db \
    CLIENT_DOWNLOADS_DIR=/app/client-downloads

# Keep application code, dependencies, and served client installers owned by root:root
# (read-only to the non-root `node` runtime user); only /tmp is writable at runtime.
COPY --from=builder --chown=root:root /client-downloads ./client-downloads

COPY --from=builder --chown=root:root /workspace/package.json /workspace/pnpm-workspace.yaml ./
COPY --from=builder --chown=root:root /workspace/node_modules ./node_modules
COPY --from=builder --chown=root:root /workspace/packages/shared/package.json ./packages/shared/
COPY --from=builder --chown=root:root /workspace/packages/shared/dist ./packages/shared/dist
COPY --from=builder --chown=root:root /workspace/packages/shared/node_modules ./packages/shared/node_modules
COPY --from=builder --chown=root:root /workspace/apps/api/package.json ./apps/api/
COPY --from=builder --chown=root:root /workspace/apps/api/dist ./apps/api/dist
COPY --from=builder --chown=root:root /workspace/apps/api/node_modules ./apps/api/node_modules
COPY --from=builder --chown=root:root /workspace/apps/web/dist ./apps/web/dist
# Copies config/starter-bootstrap.json and config/templates/*.json into /app/config
COPY --from=builder --chown=root:root /workspace/config ./config
COPY --from=builder --chown=root:root /workspace/gateway/redis_budget.lua ./gateway/redis_budget.lua

RUN chown root:root /app && chmod -R u=rwX,go=rX /app

USER node
EXPOSE 8080

HEALTHCHECK --interval=15s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 8080) + '/healthz').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "apps/api/dist/server.js"]
