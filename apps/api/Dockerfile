# Multi-stage nonroot Cloud Run Dockerfile for Antigravity Control Plane & Admin UI
# Build from monorepo root: docker build -f apps/api/Dockerfile -t agy-control-plane .

FROM node:24-slim AS builder
WORKDIR /workspace

ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable && corepack prepare pnpm@10.6.5 --activate

# Copy workspace manifests first for layer caching
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/tsconfig.json ./packages/shared/
COPY apps/api/package.json apps/api/tsconfig.json apps/api/tsconfig.build.json ./apps/api/
COPY apps/web/package.json ./apps/web/

# Strip unreachable corp-internal airlock mirror tarball overrides while preserving
# exact locked versions and sha512 integrity hashes, then strictly enforce --frozen-lockfile.
RUN sed -i -E 's/, tarball: http:\/\/airlock-proxy\.uplink\.goog:999\/[^}]+\}/\}/g' pnpm-lock.yaml \
 && pnpm install --frozen-lockfile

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
    SQLITE_PATH=/tmp/agy-control-plane.db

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
