# syntax=docker/dockerfile:1
# Backend image: the API (apps/api), the tick worker (apps/worker) and the migration runner, in one image.
# Build off the server, from the repo root:  docker build -f deploy/Dockerfile -t pactline-backend .
# The final stage holds three bundled .mjs files and the SQL migrations. No node_modules, no pnpm, no build step.

FROM node:24-alpine AS build
RUN corepack enable
WORKDIR /repo

COPY . .
# The store is a BuildKit cache mount, so repeat builds do not re-download packages. Only what the backend and the
# bundler need is installed (no Next.js, no frontend).
RUN --mount=type=cache,id=pactline-pnpm-store,target=/pnpm/store \
    pnpm install --frozen-lockfile --store-dir /pnpm/store --include-workspace-root \
      --filter "@pactline/api..." --filter "@pactline/worker..."
RUN pnpm bundle:backend

FROM node:24-alpine AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build --chown=node:node /repo/build/backend ./
USER node
EXPOSE 3001
CMD ["node", "dist/api.mjs"]
