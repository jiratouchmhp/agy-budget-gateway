# Multi-stage nonroot Cloud Run Dockerfile for Antigravity Control Plane & Admin UI
# Build from monorepo root: docker build -f apps/api/Dockerfile -t agy-control-plane .

# -----------------------------------------------------------------------------
# Stage 1: Cross-compile Zero-Dependency Pure-Go `agy-connect` CLI (6 targets)
# -----------------------------------------------------------------------------
FROM golang:1.24-alpine AS agy-connect-builder
WORKDIR /src/client/agy-connect

COPY client/agy-connect/ ./

RUN set -eux; \
    mkdir -p /out; \
    LDFLAGS="-s -w -X main.Version=1.0.0"; \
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
# Stage 2: Build Node/TypeScript Control Plane API & Web Admin UI
# -----------------------------------------------------------------------------
FROM node:24-slim AS builder
WORKDIR /workspace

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

# -----------------------------------------------------------------------------
# Production Runtime Stage (Nonroot UID 1000 `node` user)
# -----------------------------------------------------------------------------
FROM node:24-slim AS runtime
WORKDIR /app

ENV NODE_ENV=production \
    PORT=8080 \
    HOST=0.0.0.0 \
    WEB_DIST_DIR=/app/apps/web/dist \
    BOOTSTRAP_CONFIG_PATH=/app/config/starter-bootstrap.json \
    REDIS_LUA_PATH=/app/gateway/redis_budget.lua \
    SQLITE_PATH=/tmp/agy-control-plane.db \
    CLIENT_DOWNLOADS_DIR=/app/client-downloads

COPY --from=agy-connect-builder --chown=node:node /out ./client-downloads

COPY --from=builder --chown=node:node /workspace/package.json /workspace/pnpm-workspace.yaml ./
COPY --from=builder --chown=node:node /workspace/node_modules ./node_modules
COPY --from=builder --chown=node:node /workspace/packages/shared/package.json ./packages/shared/
COPY --from=builder --chown=node:node /workspace/packages/shared/dist ./packages/shared/dist
COPY --from=builder --chown=node:node /workspace/packages/shared/node_modules ./packages/shared/node_modules
COPY --from=builder --chown=node:node /workspace/apps/api/package.json ./apps/api/
COPY --from=builder --chown=node:node /workspace/apps/api/dist ./apps/api/dist
COPY --from=builder --chown=node:node /workspace/apps/api/node_modules ./apps/api/node_modules
COPY --from=builder --chown=node:node /workspace/apps/web/dist ./apps/web/dist
# Copies config/starter-bootstrap.json and config/templates/*.json into /app/config
COPY --from=builder --chown=node:node /workspace/config ./config
COPY --from=builder --chown=node:node /workspace/gateway/redis_budget.lua ./gateway/redis_budget.lua

USER node
EXPOSE 8080

HEALTHCHECK --interval=15s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 8080) + '/healthz').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "apps/api/dist/server.js"]
