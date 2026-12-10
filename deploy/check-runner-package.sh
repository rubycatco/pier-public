#!/usr/bin/env bash
# Exercise the final server image and the same tarball a signed-in person downloads.
set -euo pipefail
cd "$(dirname "$0")/.."
scratch=$(mktemp -d)
export COMPOSE_PROJECT_NAME="pier-package-$(basename "$scratch" | tr '[:upper:].' '[:lower:]-')"
compose=(docker compose -f compose.yaml -f deploy/runner-package-ci.compose.yaml)
cleanup() {
  "${compose[@]}" down --volumes --remove-orphans
  docker image rm "$COMPOSE_PROJECT_NAME-server" >/dev/null 2>&1 || true
  rm -rf "$scratch"
}
trap cleanup EXIT
"${compose[@]}" build pier
"${compose[@]}" up --no-build --wait
"${compose[@]}" exec -T pier node packages/server/src/main.ts bootstrap --owner tester --agent helper > "$scratch/bootstrap"
address=$("${compose[@]}" port pier 3000)
node packages/runner/scripts/download-check.ts "http://$address" "$scratch"
# A clean Linux computer added with the one command Manage shows, run as a systemd user service.
node deploy/install-check/check.ts "http://$address" "$scratch"
node packages/runner/scripts/verify.ts --tarball "$scratch/pier.tgz"
