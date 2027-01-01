# syntax=docker/dockerfile:1
#
# The Pier server as one image: the HTTP API, the web page, and the daemon
# connections. Node runs the TypeScript sources as they are, so only the web
# page is built. The daemon is not in it: it runs on the machine whose agents
# it starts, with that machine's logins. compose.yaml runs this with Postgres.
#
#   docker build -t pier .                                         # offers no runner package
#   docker build --build-context git=.git --target self-hosted .   # offers one built from this commit, as compose.yaml does

FROM node:24-slim AS base
# pnpm, at the version package.json names.
RUN corepack enable
WORKDIR /pier

FROM base AS web
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/
COPY packages/design/package.json packages/design/
COPY packages/editor/package.json packages/editor/
COPY packages/web/package.json packages/web/
RUN --mount=type=cache,target=/root/.cache pnpm install --frozen-lockfile --filter @pier/web...
COPY packages/shared packages/shared
COPY packages/design packages/design
COPY packages/editor packages/editor
COPY packages/web packages/web
# The release manifest, when the deploy wrote one, gives the page the commit it was built from, so a page
# the service worker serves from its cache can tell it is older than the server (T-579).
COPY release release
# Built in place: this stage installs only the web page's own dependencies.
RUN cd packages/web && node --run build

FROM base AS server
# The server keeps each agent's memory as a git repository and serves it with git http-backend.
RUN apt-get update && apt-get install -y --no-install-recommends git wget && rm -rf /var/lib/apt/lists/*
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
# Compose waits for the database and the server before starting Caddy. Fly checks /healthz separately.
HEALTHCHECK --interval=15s --timeout=5s --start-period=20s \
  CMD ["wget", "--no-proxy", "--timeout=4", "--tries=1", "--max-redirect=0", "-nv", "-O", "-", "http://127.0.0.1:3000/readyz"]
# The commands of pier-server: serve (the default), migrate, bootstrap, password <handle>.
ENTRYPOINT ["node", "packages/server/src/main.ts"]
CMD ["serve"]

# The runner package for the self-hosted target below, built from the commit this checkout is at. compose.yaml
# passes the checkout's .git, read-only, as the build context named git (.dockerignore keeps it out of the main
# one); only that commit's files are fetched from it, not its history or configuration.
FROM base AS runner-build
RUN apt-get update && apt-get install -y --no-install-recommends git && rm -rf /var/lib/apt/lists/*
WORKDIR /build
RUN --mount=type=bind,from=git,target=/checkout.git <<'EOF'
set -eu
git config --global --add safe.directory '*'
git init --quiet .
git fetch --quiet --depth 1 file:///checkout.git HEAD
git checkout --quiet FETCH_HEAD
EOF
# The server is built from the files here and the package from the commit: they have to be the same, or the
# server would describe a package other than the one it offers. What goes into either is compared.
RUN --mount=type=bind,target=/context <<'EOF'
set -eu
paths="package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json patches packages/shared packages/server packages/cli packages/daemon packages/runner"
differ=$(
  git ls-files -- $paths | grep -Ev '(^|/)(dist|node_modules)/|\.test\.ts$' | while read -r file; do
    cmp -s "$file" "/context/$file" || printf '  %s\n' "$file"
  done
  # .dockerignore leaves node_modules, dist and tests out of /context.
  cd /context && find $paths -type f 2>/dev/null |
    grep -E '\.(ts|tsx|mts|js|mjs|json|sql|patch)$' | while read -r file; do
      [ -e "/build/$file" ] || printf '  %s (not in the commit)\n' "$file"
    done
)
if [ -n "$differ" ]; then
  printf 'The runner package is built from the commit checked out, %s, and the server from the files here.\nThese differ from that commit:\n%s\nCommit them, or set them aside, and build again.\n' "$(git rev-parse --short HEAD)" "$differ" >&2
  exit 1
fi
EOF
RUN --mount=type=cache,target=/root/.cache pnpm install --frozen-lockfile --filter @rubycatco/pier...
RUN pnpm --filter @pier/cli build && pnpm --filter @rubycatco/pier build && node packages/runner/scripts/stage.ts

# What compose.yaml builds: the server, offering under Add a computer a runner package built from the same commit.
FROM server AS self-hosted
COPY --from=runner-build /build/build/runner-package/manifest.json /build/build/runner-package/pier.tgz /pier/runner-package/
ENV PIER_RUNNER_PACKAGE_DIR=/pier/runner-package

# Only an explicitly selected build carries a CI-verified runner release.
FROM server AS with-runner
COPY build/runner-package/manifest.json build/runner-package/pier.tgz /pier/runner-package/
ENV PIER_RUNNER_PACKAGE_DIR=/pier/runner-package

FROM server AS default
