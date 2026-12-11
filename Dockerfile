# One image: the API, the relay WebSocket and the built web app. Build context = repository root.
#   docker build -t hablo .
# better-sqlite3 is native: it is compiled (or its prebuild fetched) in stages that have a toolchain,
# and only the result is copied into the final image, which has no compilers (ADR 0016).

FROM node:22-bookworm-slim AS base
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ \
  && rm -rf /var/lib/apt/lists/* && npm install -g pnpm@12.4.2 && npm cache clean --force
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/

# Production dependencies of the API (with the better-sqlite3 binary).
FROM base AS deps
RUN pnpm install --frozen-lockfile --prod --filter "@hablo/api..."

# Build of the web app and the API.
FROM base AS build
RUN pnpm install --frozen-lockfile --filter "@hablo/api..." --filter "@hablo/web..."
COPY apps/api apps/api
COPY apps/web apps/web
RUN pnpm --filter @hablo/web build && pnpm --filter @hablo/api build

FROM node:22-bookworm-slim
ENV NODE_ENV=production \
    PORT=7310 \
    DATABASE_PATH=/data/hablo.db \
    WEB_DIST=/app/apps/web/dist
WORKDIR /app
COPY --from=deps /app/node_modules node_modules
COPY --from=deps /app/apps/api/node_modules apps/api/node_modules
COPY apps/api/package.json apps/api/
COPY --from=build /app/apps/api/dist apps/api/dist
COPY --from=build /app/apps/web/dist apps/web/dist
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME ["/data"]
EXPOSE 7310
HEALTHCHECK --interval=15s --timeout=3s --start-period=10s \
  CMD node -e "fetch('http://127.0.0.1:7310/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
# Node as PID 1 gets SIGTERM from `docker stop` and drains calls first (DRAIN_SECONDS).
CMD ["node", "--enable-source-maps", "apps/api/dist/src/main/server.js"]
