FROM node:24.22.3-alpine3.24 AS base
WORKDIR /workspace
ENV COREPACK_HOME=/opt/corepack
RUN mkdir -p "$COREPACK_HOME" \
    && corepack enable \
    && corepack prepare pnpm@10.34.9 --activate \
    && chown -R node:node "$COREPACK_HOME"

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json eslint.config.js ./
COPY packages/shared/package.json packages/shared/tsconfig.json ./packages/shared/
COPY apps/api/package.json apps/api/tsconfig.json apps/api/drizzle.config.ts ./apps/api/
RUN pnpm install --frozen-lockfile

COPY packages/shared ./packages/shared
COPY apps/api ./apps/api
RUN pnpm --filter @flowledger/shared build

FROM base AS development
ARG APP_BUILD_COMMIT=""
ARG APP_DEPLOYED_AT=""
ENV NODE_ENV=development \
    APP_BUILD_COMMIT=${APP_BUILD_COMMIT} \
    APP_DEPLOYED_AT=${APP_DEPLOYED_AT}
RUN chown -R node:node /workspace
USER node
CMD ["pnpm", "--parallel", "--filter", "@flowledger/shared", "--filter", "@flowledger/api", "dev"]

FROM base AS migration
ENV NODE_ENV=development
USER node
CMD ["pnpm", "--filter", "@flowledger/api", "db:migrate"]

FROM base AS build
RUN pnpm --filter @flowledger/api build
RUN pnpm --filter @flowledger/api deploy --prod --legacy /prod/api

FROM node:24.22.3-alpine3.24 AS production
ARG APP_BUILD_COMMIT=""
ARG APP_DEPLOYED_AT=""
WORKDIR /app
ENV NODE_ENV=production \
    APP_BUILD_COMMIT=${APP_BUILD_COMMIT} \
    APP_DEPLOYED_AT=${APP_DEPLOYED_AT}
# Apply Alpine security fixes published after the pinned base image was built.
# Reproducibility note: apk upgrade resolves current Alpine 3.24 patch versions at build time;
# replace this with an updated digest-pinned Node/Alpine base image once upstream publishes patched layers.
RUN apk upgrade --no-cache \
    && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
    /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
    /usr/local/bin/pnpm /usr/local/bin/pnpx
COPY --from=build --chown=node:node /prod/api ./
USER node
EXPOSE 3001
# Default process is the HTTP API. Background workers reuse this image with:
#   command: ["node", "dist/worker.js"]
CMD ["node", "dist/server.js"]
