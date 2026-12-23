/**
 * What `pier daemon upgrade` (service/upgrade.ts) does on a real machine: asks the server by the runner token,
 * fetches and installs the package with npm, asks the new version offline what it is, and drives launchd or systemd.
 */

import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";

import { RUNNER_PACKAGE_PATH, type RunnerPauseResponse, type RunnerSelfResponse } from "@pier/shared/protocol";

import { startMarkOf } from "../background/backgroundProcesses.ts";
import { readActiveRunIds } from "../runs/activeRuns.ts";
import { readDrainStatus } from "./drainStatus.ts";
import { runningDaemon } from "./pidFile.ts";
import type { ServiceManager } from "./serviceManager.ts";
import { readService, removeServiceFiles } from "./services.ts";
import type { OfferedPackage, PauseAnswer, SelfReport, UpgradePorts } from "./upgrade.ts";
import { currentVersion, keepVersion, pointCurrent, runnerDirectory, versionsDirectory } from "./versions.ts";

/** The package's name, under which npm installs it. */
export const PACKAGE_NAME = "@rubycatco/pier";
/** Where the server offers the package (T-49). */

export interface RealPortsOptions {
  readonly serverUrl: string;
  readonly runnerToken: string;
  readonly pierHome: string;
  /** A package file to install instead of the one the server offers. */
  readonly from: string | undefined;
  readonly service: ServiceManager;
  /** Writes this command's service file, which starts `current`, as `pier daemon install` does. */
  readonly writeService: () => Promise<void>;
  /** Aborts what the upgrade waits for, until `beyondCallingOff`. */
  readonly signal: AbortSignal;
  /** False when the signal was aborted already; otherwise it is not aborted from then on. */
  readonly beyondCallingOff: () => boolean;
  readonly print: (line: string) => void;
}

export class UpgradeRefusal extends Error {}

const run = promisify(execFile);

const failed = async (response: Response, what: string): Promise<Error> =>
  new Error(`${what}: the server answered ${response.status} ${(await response.text().catch(() => "")).slice(0, 300)}`);

export function realPorts(options: RealPortsOptions): UpgradePorts {
  const { serverUrl, runnerToken, pierHome, service: manager, signal, print } = options;
  const scriptBackup = join(runnerDirectory(pierHome), manager.kind === "launchd" ? "checkout-service.plist" : "checkout-service.service");

  const call = async (method: string, path: string, body?: unknown): Promise<Response> =>
    fetch(new URL(path, serverUrl), {
      method,
      headers: { authorization: `Bearer ${runnerToken}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
    });

  /** The package to install: the server's, checked against its digest, or the one named. */
  async function fetchPackage(into: string): Promise<{ file: string; offered: OfferedPackage | undefined }> {
    if (options.from !== undefined) return { file: options.from, offered: undefined };
    const answer = await call("GET", RUNNER_PACKAGE_PATH);
    if (answer.status === 404) throw new UpgradeRefusal("The server offers no package to upgrade to yet.");
    if (!answer.ok) throw await failed(answer, "Asking which version the server offers");
    const offered = (await answer.json()) as OfferedPackage;
    // The runner's token goes only to the digest-addressed route on this server.
    if (!/^[0-9a-f]{64}$/.test(offered.sha256) || offered.url !== `${RUNNER_PACKAGE_PATH}/${offered.sha256}.tgz`) {
      throw new UpgradeRefusal(`The server offers the package at ${JSON.stringify(offered.url)}, which is not where its digest says.`);
    }
    const download = await call("GET", offered.url);
    if (!download.ok) throw await failed(download, `Fetching ${offered.url}`);
    const bytes = Buffer.from(await download.arrayBuffer());
    const digest = createHash("sha256").update(bytes).digest("hex");
    if (digest !== offered.sha256) throw new UpgradeRefusal(`The package fetched has digest ${digest}, not ${offered.sha256} as the server says.`);
    const file = join(into, "package.tgz");
    await writeFile(file, bytes);
    return { file, offered };
  }

  /** Asks a version what it is, with nothing of this machine's runner: it must not connect with the runner's token. */
  async function selfReport(packageRoot: string): Promise<SelfReport> {
    const home = await mkdtemp(join(tmpdir(), "pier-upgrade-check-"));
    try {
      const { stdout } = await run(process.execPath, [join(packageRoot, "dist", "pier.js"), "daemon", "version", "--json"], {
        env: { PATH: process.env.PATH ?? "", HOME: home, PIER_HOME: join(home, ".pier") },
        timeout: 30_000,
        signal,
      });
      return JSON.parse(stdout) as SelfReport;
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  }

  return {
    async describe() {
      const answer = await call("GET", "/api/runner");
      if (!answer.ok) throw await failed(answer, "Asking the server about this computer");
      return (await answer.json()) as RunnerSelfResponse;
    },

    async pause(id, reason): Promise<PauseAnswer> {
      const answer = await call("POST", "/api/runner/pause", { id, reason });
      if (answer.status === 404 || answer.status === 405) return { kind: "unsupported" };
      if (answer.status === 409) return { kind: "paused_by_another", pause: ((await answer.json()) as RunnerPauseResponse).pause };
      if (!answer.ok) throw await failed(answer, "Pausing this computer");
      return { kind: "paused", pause: ((await answer.json()) as RunnerPauseResponse).pause };
    },

    async resume(id) {
      // Not when the run was called off: lifting the pause is what calling it off asks for.
      const answer = await fetch(new URL(`/api/runner/pause/${encodeURIComponent(id)}`, serverUrl), {
        method: "DELETE",
        headers: { authorization: `Bearer ${runnerToken}` },
        signal: AbortSignal.timeout(30_000),
      });
      if (!answer.ok && answer.status !== 409) throw await failed(answer, "Resuming this computer");
    },

    async prepare() {
      const staging = await mkdtemp(join(tmpdir(), "pier-upgrade-"));
      try {
        const { file, offered } = await fetchPackage(staging);
        print(`Installing ${offered === undefined ? file : `${offered.version} (${offered.gitSha.slice(0, 12)})`}…`);
        const prefix = join(staging, "prefix");
        await new Promise<void>((resolve, reject) => {
          const npm = spawn("npm", ["install", "--global", "--prefix", prefix, "--no-fund", "--no-audit", file], { stdio: ["ignore", "ignore", "pipe"], signal });
          let errors = "";
          npm.stderr.on("data", (chunk: Buffer) => {
            errors += chunk.toString();
          });
          npm.on("error", reject);
          npm.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`npm install failed (${code}): ${errors.slice(-2_000)}`))));
        });
        const packageRoot = join(prefix, "lib", "node_modules", PACKAGE_NAME);
        const report = await selfReport(packageRoot);
        const versionDirectory = await keepVersion({ pierHome, version: report.version, packageRoot });
        // Where a Run's own process starts from (runs/host/): a package without it is older than T-1138.
        const takesOver = await stat(join(versionDirectory, "dist", "run.js")).then(
          (found) => found.isFile(),
          () => false,
        );
        return { versionDirectory, report, offered, takesOver };
      } finally {
        await rm(staging, { recursive: true, force: true });
      }
    },

    readDrainStatus: () => readDrainStatus(pierHome),
    activeRunIds: () => readActiveRunIds(pierHome),
    daemonRunning: async () => (await runningDaemon(pierHome)) !== undefined,
    isAlive: async (pid, startMark) => {
      const mark = await startMarkOf(pid);
      return mark !== undefined && (startMark === null || mark === startMark);
    },
    currentVersion: () => currentVersion(pierHome),
    versionDirectory: (version) => join(versionsDirectory(pierHome), version),
    pointCurrent: (directory) => pointCurrent(pierHome, directory),

    async service() {
      const installed = await readService(manager);
      if (installed === undefined || (await manager.state())?.running !== true) return "none";
      return installed.ours ? "ours" : "script";
    },

    async stopService() {
      const installed = await readService(manager);
      if (installed !== undefined && !installed.ours) {
        await mkdir(runnerDirectory(pierHome), { recursive: true, mode: 0o700 });
        await copyFile(manager.path, scriptBackup);
      }
      await manager.bootout();
    },

    async startService() {
      if ((await readService(manager))?.ours !== true) await options.writeService();
      await manager.bootout();
      await manager.bootstrap();
    },

    async restoreScriptService() {
      await copyFile(scriptBackup, manager.path);
      await manager.bootout();
      await manager.bootstrap();
    },

    async removeService() {
      await manager.bootout();
      if ((await readService(manager))?.ours === true) await removeServiceFiles(manager);
    },

    clock: { now: () => Date.now(), sleep: (ms) => sleep(ms, undefined, { signal }) },
    print,
    beyondCallingOff: options.beyondCallingOff,
  };
}

/** Holds `runner/upgrade.lock` while `work` runs: two upgrades of one machine would pull its daemon both ways. */
export async function holdingUpgradeLock<T>(pierHome: string, work: () => Promise<T>): Promise<T> {
  const lock = join(runnerDirectory(pierHome), "upgrade.lock");
  // Who takes over a lock left by an upgrade that died: one command at a time, the one that makes this mark.
  const takeover = `${lock}.takeover`;
  await mkdir(runnerDirectory(pierHome), { recursive: true, mode: 0o700 });
  for (let attempt = 0; ; attempt += 1) {
    try {
      await writeFile(lock, `${process.pid}\n`, { flag: "wx" });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    const holder = await lockHolder(lock);
    // Named by no process: just made by another command, which has yet to write in it, unless it is old.
    if (holder === undefined && Date.now() - (await stat(lock).then((made) => made.mtimeMs, () => 0)) < 5_000) {
      await sleep(100);
      continue;
    }
    if (holder !== undefined && (await startMarkOf(holder)) !== undefined) {
      throw new UpgradeRefusal(`Another upgrade, process ${holder}, is under way.`);
    }
    if (attempt >= 5) throw new UpgradeRefusal(`${lock} was left by an upgrade that died and could not be taken over: remove it, and try again.`);
    try {
      await writeFile(takeover, `${process.pid}\n`, { flag: "wx" });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      // Another command takes it over; a mark left by one that died meanwhile goes after a minute.
      const since = await stat(takeover).then((mark) => mark.mtimeMs, () => Date.now());
      if (Date.now() - since > 60_000) await rm(takeover, { force: true });
      await sleep(100 + Math.random() * 200);
      continue;
    }
    try {
      // Still the one that died: no other command took it over before this one made its mark.
      if ((await lockHolder(lock)) === holder) await rm(lock, { force: true });
    } finally {
      await rm(takeover, { force: true });
    }
  }
  try {
    return await work();
  } finally {
    await rm(lock, { force: true });
  }
}

/** The process a lock names; undefined for one that names none. */
async function lockHolder(lock: string): Promise<number | undefined> {
  const holder = Number((await readFile(lock, "utf8").catch(() => "")).trim());
  return Number.isSafeInteger(holder) && holder > 0 ? holder : undefined;
}
