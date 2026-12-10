/**
 * Adds a clean Linux computer to a temporary Pier server with the command Manage shows, and checks what it left:
 *
 *   node deploy/install-check/check.ts http://127.0.0.1:<port> <scratch directory with the bootstrap output>
 *
 * The computer is a container (Dockerfile here) with systemd and no Node.js; an ordinary user runs
 * `curl -fsSL <server>/install.sh | sh -s -- <server>` with a bare PATH, and an owner approves its code. Then: the
 * runner is online with the package's version; the script's temporary directory is gone; the user's pier command
 * finds the Node.js the script fetched from a new shell; a process of the service's own group (as `pier bg` leaves)
 * outlives a restart, after which the same runner connects again; the same command run again changes nothing;
 * `pier daemon uninstall` stops it; and the command run once more, with nothing running, starts the service again.
 */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const [origin, directory] = process.argv.slice(2);
if (!origin || !directory || new URL(origin).hostname !== "127.0.0.1") throw new Error("Expected a temporary server on loopback and a scratch directory.");
const owner = /Owner API token\s+(\S+)/.exec(await readFile(join(directory, "bootstrap"), "utf8"))?.[1];
assert(owner, "temporary workspace bootstrap");
const manifest = JSON.parse(await readFile(new URL("../../build/runner-package/manifest.json", import.meta.url), "utf8"));

const image = "pier-install-check";
const container = `pier-install-check-${process.pid}`;
const docker = (...args: string[]): string => execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const asRoot = (script: string): string => docker("exec", container, "sh", "-c", script);
let uid = "";
/** As the user, in a new shell with a bare PATH and the session systemd gives a logged-in user. */
const userCommand = (script: string): string[] => [
  "exec", container, "runuser", "-u", "pat", "--", "env", "-i", "HOME=/home/pat", "USER=pat", "LOGNAME=pat", "SHELL=/bin/bash",
  "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin", `XDG_RUNTIME_DIR=/run/user/${uid}`,
  `DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/${uid}/bus`, "sh", "-c", script,
];
const asUser = (script: string): string => docker(...userCommand(script));
const api = async (method: string, path: string, body?: unknown): Promise<unknown> => {
  const response = await fetch(new URL(path, origin), {
    method,
    headers: { authorization: `Bearer ${owner}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  assert(response.ok, `${method} ${path}: ${response.status} ${await response.clone().text()}`);
  return response.json();
};
interface Runner { id: string; name: string; online: boolean; connected_at: string | null; version: string | null; build_sha: string | null }
const runner = async (): Promise<Runner | undefined> => ((await api("GET", "/api/runners")) as { runners: Runner[] }).runners.find((r) => r.name === "linux-check");
const until = async <T>(what: string, check: () => Promise<T | undefined>, seconds = 120): Promise<T> => {
  for (const by = Date.now() + seconds * 1_000; Date.now() < by; await sleep(1_000)) {
    const value = await check();
    if (value !== undefined) return value;
  }
  throw new Error(`Timed out waiting for ${what}.`);
};
const command = `curl -fsSL ${origin}/install.sh | sh -s -- ${origin}`;
/** Runs the command Manage shows, approving the code it prints; resolves with what it printed. */
const install = (approve: boolean): Promise<string> =>
  new Promise((resolve, reject) => {
    const child = spawn("docker", userCommand(command), { stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    let approved = false;
    const take = (chunk: Buffer): void => {
      output += chunk.toString();
      process.stdout.write(chunk);
      const code = /enter the code ([A-Z0-9]{4}-[A-Z0-9]{4})/.exec(output)?.[1];
      if (approve && code !== undefined && !approved) {
        approved = true;
        api("POST", `/api/pairings/${code}/approve`, { name: "linux-check" }).catch(reject);
      }
    };
    child.stdout.on("data", take);
    child.stderr.on("data", take);
    const timer = setTimeout(() => child.kill(), 8 * 60_000);
    child.on("exit", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(output);
      else reject(new Error(`The install command failed (${code}):\n${output}`));
    });
  });

docker("build", "--quiet", "-t", image, new URL(".", import.meta.url).pathname);
docker(
  "run", "--detach", "--name", container, "--privileged", "--cgroupns=host", "--volume", "/sys/fs/cgroup:/sys/fs/cgroup:rw",
  "--tmpfs", "/run", "--tmpfs", "/run/lock", "--network", "host", image,
);
try {
  uid = await until("the container's systemd", async () => {
    try {
      const id = asRoot("id -u pat");
      asRoot(`test -S /run/user/${id}/bus`);
      return id;
    } catch {
      return undefined;
    }
  });
  assert.throws(() => asUser("command -v node"), "a computer without Node.js");

  // --- From nothing: paired, installed, running as the service. ---
  await install(true);
  const first = await until("the runner online", async () => {
    const seen = await runner();
    return seen?.online === true ? seen : undefined;
  });
  assert.equal(first.build_sha, manifest.gitSha);
  assert.match(first.version ?? "", new RegExp(`^${manifest.version.replaceAll(".", "\\.")}\\+`));
  assert.equal(asRoot("ls -d /tmp/pier-install.* 2>/dev/null || true"), "", "the script's temporary directory is gone");
  const status = asUser("~/.local/bin/pier daemon status");
  assert.match(status, /Service: +pier-daemon\.service, running/);
  assert.match(asUser("cat ~/.local/bin/pier"), /\/home\/pat\/\.pier\/runner\/node\/node-v24\.[\d.]+-linux-(x64|arm64)\/bin\/node/);
  // From a new shell, upgrade finds the npm beside that Node.js: the server offers this build, so nothing changes.
  assert.match(asUser("~/.local/bin/pier daemon upgrade"), /runs already\. Nothing changed\./);
  assert.match(asUser("~/.local/bin/pier daemon doctor || true"), /Lingering|ok +Service running/);

  // --- A process in the service's group, as `pier bg` starts one, outlives a restart; the same runner comes back. ---
  const child = asUser("setsid sleep 1000 >/dev/null 2>&1 </dev/null & echo $!");
  const group = asUser("systemctl --user show pier-daemon.service --property=ControlGroup --value");
  asRoot(`echo ${child} > /sys/fs/cgroup${group}/cgroup.procs`);
  asUser("systemctl --user restart pier-daemon.service");
  asRoot(`kill -0 ${child}`);
  const restarted = await until("the runner back after a restart", async () => {
    const seen = await runner();
    return seen?.online === true && seen.connected_at !== first.connected_at ? seen : undefined;
  });
  assert.equal(restarted.id, first.id);

  // --- The same command again: the service runs this build, so nothing changes. ---
  const again = await install(false);
  assert.match(again, /paired with .* already/);
  assert.match(again, /runs already\. Nothing changed\./);
  assert.equal((await runner())?.connected_at, restarted.connected_at);

  // --- Uninstalled: stopped, and gone from the service manager. ---
  asUser("~/.local/bin/pier daemon uninstall");
  await until("the runner offline", async () => ((await runner())?.online === false ? true : undefined), 60);
  assert.match(asUser("~/.local/bin/pier daemon status"), /Service: +not installed/);

  // --- Paired, and nothing runs: the same command starts the service at once, and leaves the computer unpaused. ---
  assert.match(await install(false), /No daemon ran here/);
  const back = await until("the runner online again", async () => {
    const seen = (await api("GET", "/api/runners")) as { runners: (Runner & { pause: unknown })[] };
    const found = seen.runners.find((r) => r.name === "linux-check");
    return found?.online === true && found.pause === null ? found : undefined;
  });
  assert.equal(back.id, first.id);
  asUser("~/.local/bin/pier daemon uninstall");
  console.log(`Installed, restarted, reinstalled and uninstalled ${manifest.version} (${manifest.gitSha.slice(0, 12)}) on a clean Linux computer.`);
} finally {
  try {
    console.log(docker("exec", container, "sh", "-c", "tail -n 40 /home/pat/.pier/daemon.log 2>/dev/null || true"));
  } catch {}
  docker("rm", "--force", container);
}
