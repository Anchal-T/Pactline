# syntax=docker/dockerfile:1
# Backend image: the API (apps/api), the tick worker (apps/worker) and the migration runner, in one image.
# Build off the server, from the repo root:  docker build -f deploy/Dockerfile -t pactline-backend .
# The final stage holds the bundled entrypoints, shared chunks, SQL migrations and worker health probe.

FROM node:24-alpine AS build
RUN corepack enable
WORKDIR /repo

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY apps/api ./apps/api
COPY apps/worker ./apps/worker
COPY apps/mcp ./apps/mcp
COPY packages ./packages
COPY scripts/bundle-backend.mjs ./scripts/
COPY scripts/mcp-backend-entry.ts ./scripts/
COPY data/fixtures/demo-events ./data/fixtures/demo-events
COPY data/fixtures/equipment-packages.json ./data/fixtures/
COPY data/fixtures/project-schedule.json ./data/fixtures/
COPY data/specs/pump-reference.json ./data/specs/
COPY data/market-reports ./data/market-reports
COPY data/eval/lead-time ./data/eval/lead-time
COPY data/fixtures/quote-leveling.json ./data/fixtures/
COPY data/fixtures/quotes ./data/fixtures/quotes
# The store is a BuildKit cache mount, so repeat builds do not re-download packages. Only what the backend and the
# bundler need is installed (no Next.js, no frontend).
RUN --mount=type=cache,id=pactline-pnpm-store,target=/pnpm/store \
    pnpm install --frozen-lockfile --store-dir /pnpm/store --include-workspace-root \
      --filter "@pactline/api..." --filter "@pactline/worker..." --filter "@pactline/mcp..."
RUN pnpm bundle:backend

FROM node:24-alpine AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build --chown=node:node /repo/build/backend ./
COPY deploy/worker-healthcheck.sh ./
USER node
EXPOSE 3001 3100
CMD ["node", "dist/api.mjs"]
