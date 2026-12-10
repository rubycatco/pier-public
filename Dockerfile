# syntax=docker/dockerfile:1
#
# The Pier server as one image: the HTTP API, the web page, and the daemon
# connections. Node runs the TypeScript sources as they are, so only the web
# page is built. The daemon is not in it: it runs on the machine whose agents
# it starts, with that machine's logins. compose.yaml runs this with Postgres.
#
#   docker build -t pier .

FROM node:24-slim AS base
# pnpm, at the version package.json names.
RUN corepack enable
WORKDIR /pier

FROM base AS web
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/
COPY packages/web/package.json packages/web/
RUN --mount=type=cache,target=/root/.cache pnpm install --frozen-lockfile --filter @pier/web...
COPY packages/shared packages/shared
COPY packages/web packages/web
# Built in place: this stage installs only the web page's own dependencies.
RUN cd packages/web && node --run build

FROM base AS server
# The server keeps each agent's memory as a git repository and serves it with git http-backend.
RUN apt-get update && apt-get install -y --no-install-recommends git && rm -rf /var/lib/apt/lists/*
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/shared/package.json packages/shared/
COPY packages/server/package.json packages/server/
# pnpm itself and its package store stay in the build cache, out of the image.
RUN --mount=type=cache,target=/root/.cache pnpm install --frozen-lockfile --prod --filter @pier/server...
COPY packages/shared/src packages/shared/src
COPY packages/server/src packages/server/src
COPY packages/server/drizzle packages/server/drizzle
COPY release release
# The manual pier manual serves (packages/server/src/manual/).
COPY docs/manual docs/manual
COPY --from=web /pier/packages/web/dist packages/web/dist
# A named volume mounted here starts out owned by the user below.
RUN mkdir /data && chown node:node /data

USER node
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3000 PIER_DATA_DIR=/data
EXPOSE 3000
VOLUME /data
HEALTHCHECK --interval=15s --timeout=5s --start-period=20s \
  CMD ["node", "-e", "fetch('http://127.0.0.1:3000/healthz').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
# The commands of pier-server: serve (the default), migrate, bootstrap, password <handle>.
ENTRYPOINT ["node", "packages/server/src/main.ts"]
CMD ["serve"]

# Only an explicitly selected build carries a CI-verified runner release.
FROM server AS with-runner
COPY build/runner-package/manifest.json build/runner-package/pier.tgz /pier/runner-package/
ENV PIER_RUNNER_PACKAGE_DIR=/pier/runner-package

FROM server AS default
