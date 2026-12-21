#!/bin/sh
# Adds this computer to a Pier server and runs its daemon as a service (launchd on macOS, systemd on Linux):
#
#   curl -fsSL https://your-pier.example/install.sh | sh -s -- https://your-pier.example [NAME...]
#
# NAMEs are variables of this shell the agents' runtimes need, such as ANTHROPIC_API_KEY, which the service is given
# when it is set up (pier daemon install or upgrade NAME...); a service there already keeps its own. It takes PATH, and
# nothing else of this shell's otherwise.
#
# The Pier server serves this script with the runner package it offers written in below. In order:
#   1. Checks this system, and that a service can run here, before anything changes.
#   2. Uses Node.js 24 or later with npm from PATH; else fetches Node.js into PIER_HOME/runner/node, checked against
#      the digest below. Neither the system's Node.js nor any shell startup file is touched.
#   3. Pairs this computer with the server, unless PIER_HOME/runner.json already is for it: shows a code that an owner
#      approves in the web page (Computers, Add a computer).
#   4. Fetches the package with the runner token this computer was given, and checks it against the digest below.
#   5. Installs it as the service: `pier daemon install` on a computer paired just now; `pier daemon upgrade --from`
#      on one paired before, which waits for its daemon's turns to end, and does nothing when the service already
#      runs this build.
#   6. Writes ~/.local/bin/pier, which runs the version the service runs.
#
# Everything is in main(), called on the last line: a download cut short runs nothing.
set -eu

PIER_PACKAGE_VERSION='{{PACKAGE_VERSION}}'
PIER_PACKAGE_SHA256='{{PACKAGE_SHA256}}'
# Set when the server offers no package this script can install: why, and what to do instead.
PIER_UNAVAILABLE='{{UNAVAILABLE}}'

# Node.js for computers without 24 or later; packages/server/scripts/pin-node.ts sets these from nodejs.org.
NODE_VERSION='24.24.0'
NODE_SHA256_darwin_arm64='a729e07b7a04780eaf657544ab0a6d6c25a64a06f835cbc4caf50d9fe4126e14'
NODE_SHA256_darwin_x64='584e8ea7a28ae61bd74d550c23883026b6febf7c0def35588a0ff62128875272'
NODE_SHA256_linux_arm64='b6f6681e3560e4d61ffbcd6686e25640624276f4b6b28015647bbeee0fb9a5a8'
NODE_SHA256_linux_x64='dde10a3a9dc4b3a942ecd0aef322dd9ed3ad869eebe7988cfba8101efd6ea937'

say() { printf '%s\n' "$*"; }
fail() {
  printf 'pier install: %s\n' "$*" >&2
  exit 1
}

# The server as an origin, `https://host[:port]`; plain http only on this computer itself.
server_origin() {
  origin=${1%/}
  if printf '%s' "$origin" | grep -Eq '^https://[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?(:[0-9]{1,5})?$'; then
    printf '%s' "$origin"
  elif printf '%s' "$origin" | grep -Eq '^http://(127\.0\.0\.1|localhost|\[::1\])(:[0-9]{1,5})?$'; then
    printf '%s' "$origin"
  else
    fail "\"$1\" is not the address of a Pier server, such as https://pier.example: https, with no path."
  fi
}

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | cut -d ' ' -f 1
  else
    shasum -a 256 "$1" | cut -d ' ' -f 1
  fi
}

# Node.js 24 or later, with npm beside it, from PATH: the directory it is in, or nothing.
node_on_path() {
  command -v node >/dev/null 2>&1 && command -v npm >/dev/null 2>&1 || return 0
  major=$(node -p 'process.versions.node.split(".")[0]' </dev/null 2>/dev/null) || return 0
  [ "${major:-0}" -ge 24 ] 2>/dev/null || return 0
  dirname "$(command -v node)"
}

# Node.js of PIER_HOME's own, fetched once and checked: its bin directory.
private_node() {
  os=$1 arch=$2
  name="node-v$NODE_VERSION-$os-$arch"
  home="$PIER_HOME/runner/node"
  if [ ! -x "$home/$name/bin/node" ]; then
    eval "expected=\${NODE_SHA256_${os}_${arch}}"
    if [ "$os" = linux ] && { [ -e /etc/alpine-release ] || ldd --version 2>&1 | grep -qi musl; }; then
      fail "Node.js 24 or later is not on PATH, and nodejs.org has none for musl systems such as Alpine. Install Node.js 24 with npm, and run this again."
    fi
    # Said on stderr: what this prints on stdout is the directory.
    say "Fetching Node.js $NODE_VERSION for Pier into ${home}…" >&2
    mkdir -p "$home"
    curl -fsSL --proto '=https' "https://nodejs.org/dist/v$NODE_VERSION/$name.tar.gz" -o "$staging/node.tar.gz" ||
      fail "Could not fetch Node.js from nodejs.org."
    [ "$(sha256_of "$staging/node.tar.gz")" = "$expected" ] || fail "The Node.js fetched is not the one this script names: its digest differs."
    tar -xzf "$staging/node.tar.gz" -C "$staging"
    rm -rf "${home:?}/$name"
    mv "$staging/$name" "$home/$name"
  fi
  printf '%s' "$home/$name/bin"
}

main() {
  [ -z "$PIER_UNAVAILABLE" ] || fail "$PIER_UNAVAILABLE"
  [ -n "${1:-}" ] || fail "Name the server: curl -fsSL https://your-pier.example/install.sh | sh -s -- https://your-pier.example"
  server=$(server_origin "$1")
  shift
  PIER_HOME=${PIER_HOME:-$HOME/.pier}
  case $PIER_HOME in /*) ;; *) PIER_HOME="$(pwd)/$PIER_HOME" ;; esac
  export PIER_HOME
  # The daemon commands below would take these for the service's own.
  unset PIER_URL PIER_RUNNER_TOKEN

  # --- 1. This system, and its service manager ---
  case $(uname -s) in
    Darwin) os=darwin ;;
    Linux) os=linux ;;
    *) fail "Pier runs agents on macOS and Linux, not on $(uname -s)." ;;
  esac
  case $(uname -m) in
    arm64 | aarch64) arch=arm64 ;;
    x86_64 | amd64) arch=x64 ;;
    *) fail "Pier runs on x64 and arm64 computers, not on $(uname -m)." ;;
  esac
  for tool in curl tar; do command -v "$tool" >/dev/null 2>&1 || fail "$tool is needed, and not on PATH."; done
  # The service has one name per user. One there already, with no login of this computer's in PIER_HOME, runs a
  # daemon of another home, or one started with a runner token (bootstrap's): pairing anew would replace it.
  if [ ! -e "$PIER_HOME/runner.json" ]; then
    if [ "$os" = linux ]; then
      service_file="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/pier-daemon.service"
    else
      service_file="$HOME/Library/LaunchAgents/com.rubycatco.pier.daemon.plist"
    fi
    [ ! -e "$service_file" ] ||
      fail "This user runs a Pier daemon already ($service_file), and $PIER_HOME holds no login of this computer's: adding this computer anew would replace that daemon. Upgrade that one instead (pier daemon upgrade; for a daemon started with a runner token, see Moving a computer from a checkout to the service in docs/computers.md), or run this as another user."
  fi
  if [ "$os" = linux ]; then
    systemctl --user show-environment >/dev/null 2>&1 ||
      fail "systemctl --user cannot reach this user's service manager: there is no systemd, or this shell has no user session (as under su or sudo). Log in as this user directly, and run this again."
  else
    launchctl print "gui/$(id -u)" >/dev/null 2>&1 ||
      fail "This user is not logged in to this Mac's desktop, which a launchd agent needs. Log in, and run this again."
  fi

  staging=$(mktemp -d "${TMPDIR:-/tmp}/pier-install.XXXXXX")
  trap 'rm -rf "$staging"' EXIT
  trap 'exit 130' INT TERM

  # --- 2. Node.js ---
  node_bin=$(node_on_path)
  if [ -z "$node_bin" ]; then
    node_bin=$(private_node "$os" "$arch")
  fi
  PATH="$node_bin:$PATH"
  export PATH
  node="$node_bin/node"
  say "Using Node.js $("$node" --version </dev/null) at $node."

  # --- 3 and 4. Pairing, and the package ---
  helper="$staging/helper.mjs"
  cat >"$helper" <<'HELPER'
import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const [command, given, pierHome, ...rest] = process.argv.slice(2);
const server = new URL(given).origin;
const saved = join(pierHome, "runner.json");
const fail = (message) => {
  console.error(`pier install: ${message}`);
  process.exit(1);
};
const readSaved = async () => {
  try {
    return JSON.parse(await readFile(saved, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    fail(`${saved} cannot be read: ${error.message}`);
  }
};
const post = async (path, body) => {
  const response = await fetch(new URL(path, server), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    redirect: "error",
  });
  const answer = await response.json().catch(() => ({}));
  if (!response.ok) fail(answer.error?.message ?? `${server} answered ${response.status}.`);
  return answer;
};

if (command === "paired") {
  // Whether this computer is paired with the server already; one paired with another server is left alone.
  const runner = await readSaved();
  if (runner === undefined) process.exit(3);
  if (new URL(runner.server_url).origin !== server) {
    fail(`This computer runs agents for ${runner.server_url} (${saved}). Uninstall that first (pier daemon uninstall, then remove the file).`);
  }
} else if (command === "pair") {
  const pairing = await post("/pair/start", { machine: hostname() });
  console.log(`\nTo add this computer, enter the code ${pairing.code} in Computers, Add a computer, or open\n\n  ${new URL(`/#/pair/${pairing.code}`, server).href}\n\nsigned in as an owner of ${server}.`);
  console.log(`Waiting for it, until ${new Date(pairing.expires_at).toLocaleTimeString()}…`);
  for (;;) {
    await sleep(2_000);
    const claimed = await post("/pair/claim", { pairing_id: pairing.pairing_id, secret: pairing.secret });
    if (claimed.status === "waiting") continue;
    await mkdir(pierHome, { recursive: true, mode: 0o700 });
    const temporary = `${saved}.${process.pid}`;
    await writeFile(temporary, `${JSON.stringify({ server_url: server, runner_name: claimed.runner_name, runner_token: claimed.runner_token }, null, 2)}\n`, { mode: 0o600 });
    await rename(temporary, saved);
    console.log(`Added as ${claimed.runner_name}.`);
    break;
  }
} else if (command === "fetch") {
  // The runner token goes only to the server it was given by, and only to the package's own address.
  const [sha256, file] = rest;
  const runner = await readSaved();
  if (runner === undefined || new URL(runner.server_url).origin !== server) fail(`${saved} is not for ${server}.`);
  const response = await fetch(new URL(`/api/runner/package/${sha256}.tgz`, server), {
    headers: { authorization: `Bearer ${runner.runner_token}` },
    redirect: "error",
  });
  if (response.status === 404) fail(`${server} offers another package now than when this script was fetched: run the command again.`);
  if (!response.ok) fail(`Fetching the package: ${server} answered ${response.status}.`);
  const bytes = Buffer.from(await response.arrayBuffer());
  const digest = createHash("sha256").update(bytes).digest("hex");
  if (digest !== sha256) fail(`The package fetched has digest ${digest}, not ${sha256} as the server says.`);
  await writeFile(file, bytes);
} else {
  fail(`unknown helper command ${command}`);
}
HELPER

  if "$node" "$helper" paired "$server" "$PIER_HOME" </dev/null; then
    paired_before=yes
    say "This computer is paired with $server already."
  else
    [ $? -eq 3 ] || exit 1
    paired_before=no
    "$node" "$helper" pair "$server" "$PIER_HOME" </dev/null
  fi

  say "Fetching Pier ${PIER_PACKAGE_VERSION}…"
  "$node" "$helper" fetch "$server" "$PIER_HOME" "$PIER_PACKAGE_SHA256" "$staging/pier.tgz" </dev/null

  # --- 5. The package, as the service ---
  # Installed as `npm install --global` does, with its dependencies inside it, into a directory that goes again.
  npm install --global --prefix "$staging/prefix" --no-fund --no-audit --no-update-notifier --loglevel=error "$staging/pier.tgz" </dev/null >/dev/null ||
    fail "npm could not install the package."
  pier="$staging/prefix/lib/node_modules/@rubycatco/pier/dist/pier.js"
  if [ "$paired_before" = no ]; then
    "$node" "$pier" daemon install "$@" </dev/null
  else
    # NAMEs go to a service written now (moving a daemon run by hand); one there already keeps its own.
    "$node" "$pier" daemon upgrade --from "$staging/pier.tgz" "$@" </dev/null
  fi

  # --- 6. The pier command ---
  bin="$HOME/.local/bin"
  wrapper="$bin/pier"
  mark="# Written by Pier's install.sh."
  if [ -e "$wrapper" ] && ! grep -qF "$mark" "$wrapper" 2>/dev/null; then
    say "Left $wrapper as it is: something else wrote it. The service's pier is $PIER_HOME/runner/current/dist/pier.js."
  else
    mkdir -p "$bin"
    quote() { printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"; }
    # The home it was installed in, unless one is set; and the Node.js and npm it runs on first, which upgrade uses.
    printf '#!/bin/sh\n%s\n# Runs the version the daemon runs, with the Node.js it runs on.\n[ -n "${PIER_HOME:-}" ] || PIER_HOME=%s\nexport PIER_HOME\nPATH=%s:"$PATH"\nexport PATH\nexec %s %s "$@"\n' \
      "$mark" "$(quote "$PIER_HOME")" "$(quote "$node_bin")" "$(quote "$node")" "$(quote "$PIER_HOME/runner/current/dist/pier.js")" >"$wrapper.$$"
    chmod 755 "$wrapper.$$"
    mv "$wrapper.$$" "$wrapper"
    case ":$PATH:" in
      *":$bin:"*) ;;
      *) say "The pier command is in $bin, which is not on PATH. Add it in your shell's startup file: export PATH=\"$bin:\$PATH\"" ;;
    esac
  fi
  say "Done. pier daemon status says how the service stands; pier daemon logs -f follows its log."
}

main "$@"
