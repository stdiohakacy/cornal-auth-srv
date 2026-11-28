# syntax=docker/dockerfile:1
# One image build, two entry points: the Nest service (APP_ROLE picks login/api/worker)
# and the DB-less authz-agent sidecar.
FROM node:24.22.1-alpine AS base
WORKDIR /app
RUN corepack enable && corepack prepare pnpm@10.34.5 --activate
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./

FROM base AS prod-deps
RUN pnpm install --frozen-lockfile --prod --ignore-scripts

FROM base AS build
RUN pnpm install --frozen-lockfile
COPY tsconfig.json tsconfig.build.json nest-cli.json ./
COPY src ./src
RUN pnpm build

FROM node:24.22.1-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
# Mount point for the agent's Unix socket; a fresh named volume inherits this ownership.
RUN mkdir -p /var/run/cornal && chown node:node /var/run/cornal
USER node

FROM runtime AS auth-srv
EXPOSE 3000
CMD ["node", "dist/main.js"]

FROM runtime AS authz-agent
EXPOSE 9901
CMD ["node", "dist/agent/main.js"]
