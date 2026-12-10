#!/bin/bash
# Runs the Pier daemon of this checkout as a launchd agent on macOS (the npm package has
# `pier daemon install` instead): it starts when you log in,
# and launchd starts it again whenever it exits.
#
#   deploy/launchd/pier-daemon.sh install [NAME...]       # after pnpm --filter @pier/daemon start login
#   PIER_URL=https://pier.example PIER_RUNNER_TOKEN=<runner token> deploy/launchd/pier-daemon.sh install [NAME...]
#   deploy/launchd/pier-daemon.sh uninstall
#
# After pnpm --filter @pier/daemon start login the daemon finds its server and token in
# $PIER_HOME/runner.json; PIER_URL and PIER_RUNNER_TOKEN, when set, go along
# and are used instead.
#
# install takes this shell's PATH along, because launchd's own reaches neither
# node nor the agents' runtimes (claude, codex, agy); install again after
# moving them. Nothing else of this shell's environment goes along: name the
# variables the runtimes need from it, such as ANTHROPIC_API_KEY, to take them
# too. The runner token and those variables are kept in the agent's plist,
# readable by you only. Output goes to $PIER_HOME/daemon.log.
set -euo pipefail

LABEL=com.rubycatco.pier.daemon
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
SERVICE="gui/$(id -u)/$LABEL"

case "${1:-}" in
  install) shift ;;
  uninstall)
    launchctl bootout "$SERVICE" 2>/dev/null || true
    rm -f "$PLIST"
    echo "Removed $LABEL; the daemon is stopped."
    exit 0
    ;;
  *)
    echo "Usage: $0 install [NAME...] | uninstall" >&2
    exit 2
    ;;
esac

repo=$(cd "$(dirname "$0")/../.." && pwd)
node=$(command -v node) || { echo "node is not on PATH." >&2; exit 1; }
pier_home=${PIER_HOME:-$HOME/.pier}
# Absolute: the daemon runs in another directory.
mkdir -p "$pier_home"
pier_home=$(cd "$pier_home" && pwd)
if [ -z "${PIER_RUNNER_TOKEN:-}" ] && [ ! -f "$pier_home/runner.json" ]; then
  echo "This computer has no runner token: run pnpm --filter @pier/daemon start login first, or set PIER_URL and PIER_RUNNER_TOKEN." >&2
  exit 1
fi
if [ -n "${PIER_RUNNER_TOKEN:-}" ] && [ -z "${PIER_URL:-}" ]; then
  echo "Set PIER_URL to the server the runner token is for, such as https://pier.example" >&2
  exit 1
fi
if [ ! -f "$repo/packages/cli/dist/pier.js" ]; then
  echo "Build the pier command first: pnpm --filter @pier/cli build" >&2
  exit 1
fi

xml() { printf '%s' "$1" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g'; }

passed=""
for name in "$@"; do
  case "$name" in
    PATH | PIER_URL | PIER_RUNNER_TOKEN | PIER_HOME) continue ;;
    *[!A-Za-z0-9_]* | [0-9]* | "") echo "Not a variable name: $name" >&2; exit 2 ;;
  esac
  if [ -z "${!name+set}" ]; then
    echo "$name is not exported in this shell." >&2
    exit 1
  fi
  passed="$passed    <key>$name</key><string>$(xml "${!name}")</string>
"
done

given=""
for name in PIER_URL PIER_RUNNER_TOKEN; do
  if [ -n "${!name:-}" ]; then
    given="$given    <key>$name</key><string>$(xml "${!name}")</string>
"
  fi
done

mkdir -p "$(dirname "$PLIST")"
(
  umask 077
  cat >"$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>$(xml "$node")</string>
    <string>$(xml "$repo/packages/daemon/src/main.ts")</string>
  </array>
  <key>WorkingDirectory</key><string>$(xml "$repo/packages/daemon")</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>$(xml "$PATH")</string>
$given    <key>PIER_HOME</key><string>$(xml "$pier_home")</string>
$passed  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>$(xml "$pier_home/daemon.log")</string>
  <key>StandardErrorPath</key><string>$(xml "$pier_home/daemon.log")</string>
</dict>
</plist>
EOF
)
plutil -lint "$PLIST" >/dev/null

# Replace a daemon installed before, rather than run two.
launchctl bootout "$SERVICE" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$PLIST"
echo "Installed $LABEL: the daemon runs now and at every login, and is restarted when it exits."
echo "Log: tail -f $pier_home/daemon.log"
