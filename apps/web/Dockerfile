FROM node:24.22.3-alpine3.24 AS base
WORKDIR /workspace
ENV COREPACK_HOME=/opt/corepack
RUN mkdir -p "$COREPACK_HOME" \
    && corepack enable \
    && corepack prepare pnpm@10.34.9 --activate \
    && chown -R node:node "$COREPACK_HOME"

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json eslint.config.js ./
COPY packages/shared/package.json packages/shared/tsconfig.json ./packages/shared/
RUN mkdir -p apps/web
COPY apps/web/package.json apps/web/tsconfig*.json apps/web/vite.config.ts ./apps/web/
RUN pnpm install --frozen-lockfile

COPY packages/shared ./packages/shared
COPY apps/web ./apps/web
RUN pnpm --filter @flowledger/shared build

FROM base AS development
ENV NODE_ENV=development
RUN chown -R node:node /workspace
USER node
CMD ["pnpm", "--parallel", "--filter", "@flowledger/shared", "--filter", "@flowledger/web", "dev"]

FROM base AS build
RUN pnpm --filter @flowledger/web build

FROM node:24.22.3-alpine3.24 AS production
WORKDIR /app
ENV NODE_ENV=production
# Apply Alpine security fixes published after the pinned base image was built.
# Reproducibility note: apk upgrade resolves current Alpine 3.24 patch versions at build time;
# replace this with an updated digest-pinned Node/Alpine base image once upstream publishes patched layers.
RUN apk upgrade --no-cache \
    && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
    /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
    /usr/local/bin/pnpm /usr/local/bin/pnpx
COPY --chown=node:node apps/web/server.mjs ./server.mjs
COPY --from=build --chown=node:node /workspace/apps/web/dist ./dist
USER node
EXPOSE 4173
CMD ["node", "server.mjs"]
