# syntax=docker/dockerfile:1
# API + worker in one container (apps/server, ADR-0016). The web app deploys to Vercel separately.
#   docker build -t lead-automation-server .
#   docker run --env-file .env -p 4000:4000 lead-automation-server

FROM node:24-alpine AS base
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH
RUN corepack enable
WORKDIR /repo

FROM base AS build
COPY . .
RUN --mount=type=cache,id=pnpm,target=/pnpm/store pnpm install --frozen-lockfile
RUN pnpm turbo run build --filter=@repo/server
# A self-contained copy with only production dependencies (workspace packages are bundled by tsup).
# Without the peer flags, optional peers of better-auth (Next.js, React, Playwright...) get installed.
RUN pnpm --filter=@repo/server --config.auto-install-peers=false --config.dedupe-peer-dependents=false \
      deploy --prod --legacy /out \
 && cp -r apps/server/dist /out/dist \
 && cp -r packages/db/drizzle /out/drizzle

FROM node:24-alpine AS runtime
ENV NODE_ENV=production MIGRATIONS_DIR=/app/drizzle API_PORT=4000 API_HOST=0.0.0.0
WORKDIR /app
COPY --from=build --chown=node:node /out ./
USER node
EXPOSE 4000
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s CMD wget -qO- http://127.0.0.1:4000/readyz || exit 1
CMD ["node", "--enable-source-maps", "dist/main.js"]
