/**
 * What the daemon tells the server of its machine (`runner:machine`): how much memory new work can still get, and
 * how full the disk holding its state directory is. Each reading fails on its own, as null, and never throws:
 * the server then keeps the last one that did not fail.
 */

import { execFile } from "node:child_process";
import { readFile, statfs } from "node:fs/promises";
import { homedir, totalmem } from "node:os";
import { join, relative, sep } from "node:path";

import { MACHINE_DISK_PATH_LIMIT, type MachineDiskReading, type MachineMemoryReading } from "@pier/shared/protocol";

export interface MachineReadingDeps {
  readonly platform?: NodeJS.Platform;
  /** Reads a text file, null when it cannot. */
  readonly readText?: (file: string) => Promise<string | null>;
  /** Runs `vm_stat` and gives its output, null when it cannot. */
  readonly vmStat?: () => Promise<string | null>;
  readonly totalMemory?: () => number;
  readonly statfs?: (path: string) => Promise<{ blocks: number; bfree: number; bavail: number; bsize: number; frsize?: number }>;
  readonly home?: string;
}

export interface MachineReading {
  readonly memory: MachineMemoryReading | null;
  readonly disk: MachineDiskReading | null;
}

export async function readMachine(pierHome: string, deps: MachineReadingDeps = {}): Promise<MachineReading> {
  const [memory, disk] = await Promise.all([
    readMemory(deps).catch(() => null),
    readDisk(pierHome, deps).catch(() => null),
  ]);
  return { memory, disk };
}

const readTextFile = (file: string): Promise<string | null> => readFile(file, "utf8").catch(() => null);

const runVmStat = (): Promise<string | null> =>
  new Promise((resolve) => {
    execFile("/usr/bin/vm_stat", [], { timeout: 5_000, encoding: "utf8", maxBuffer: 1024 * 1024 }, (error, stdout) =>
      resolve(error === null ? stdout : null),
    );
  });

export async function readMemory(deps: MachineReadingDeps = {}): Promise<MachineMemoryReading | null> {
  const platform = deps.platform ?? process.platform;
  if (platform === "linux") {
    const read = deps.readText ?? readTextFile;
    const meminfo = await read("/proc/meminfo");
    const host = meminfo === null ? null : parseMeminfo(meminfo);
    if (host === null) return null;
    return boundByCgroups(host, await readCgroupLimits(read));
  }
  if (platform === "darwin") {
    const output = await (deps.vmStat ?? runVmStat)();
    return output === null ? null : memoryFromVmStat(output, (deps.totalMemory ?? totalmem)());
  }
  return null;
}

/** MemTotal and MemAvailable from `/proc/meminfo` (kB), as `free` reports them; null when either is missing. */
export function parseMeminfo(meminfo: string): MachineMemoryReading | null {
  const bytes = (name: string): number | null => {
    const match = new RegExp(`^${name}:\\s+(\\d+) kB$`, "m").exec(meminfo);
    return match === null ? null : Number(match[1]) * 1024;
  };
  const total = bytes("MemTotal");
  const available = bytes("MemAvailable");
  if (total === null || available === null) return null;
  return valid({ total, available: Math.min(available, total) });
}

/**
 * Activity Monitor's "Memory Used" is app memory (anonymous pages less purgeable ones), wired memory and what the
 * compressor occupies; the rest, file cache included, is what new work can still get. Free pages alone, as
 * `os.freemem` counts, leave out the cache, and show a busy Mac as all but full.
 */
export function memoryFromVmStat(output: string, total: number): MachineMemoryReading | null {
  const pageSize = /page size of (\d+) bytes/.exec(output);
  if (pageSize === null) return null;
  const pages = (label: string): number | null => {
    const match = new RegExp(`^${label}:\\s+(\\d+)\\.?$`, "m").exec(output);
    return match === null ? null : Number(match[1]);
  };
  const anonymous = pages("Anonymous pages");
  const purgeable = pages("Pages purgeable");
  const wired = pages("Pages wired down");
  const compressor = pages("Pages occupied by compressor");
  if (anonymous === null || purgeable === null || wired === null || compressor === null) return null;
  const used = (Math.max(0, anonymous - purgeable) + wired + compressor) * Number(pageSize[1]);
  return valid({ total, available: Math.max(0, total - used) });
}

/** A hard memory limit on one cgroup level, with what that level uses now. */
export interface CgroupLimit {
  readonly limit: number;
  readonly usage: number;
}

/**
 * `/proc/meminfo` describes the host, or what a container's lxcfs makes of it. Each hard limit on a cgroup this
 * daemon runs in bounds it: the total is the smallest limit, and what is available is at most the room left
 * under each (its limit less what that level, siblings of this daemon included, uses).
 */
export function boundByCgroups(host: MachineMemoryReading, limits: readonly CgroupLimit[]): MachineMemoryReading | null {
  let { total, available } = host;
  for (const { limit, usage } of limits) {
    total = Math.min(total, limit);
    available = Math.min(available, Math.max(0, limit - usage));
  }
  return valid({ total, available: Math.min(available, total) });
}

// cgroup v1 writes "no limit" as a page-rounded LONG_MAX, v2 as "max".
const NO_LIMIT = 2 ** 60;

function parseLimit(text: string | null): number | null {
  const value = text?.trim();
  if (value === undefined || !/^\d+$/.test(value)) return null;
  const bytes = Number(value);
  return Number.isSafeInteger(bytes) && bytes < NO_LIMIT ? bytes : null;
}

/**
 * The hard memory limits on this process's cgroup and each one above it up to the root it can see: v2's
 * `memory.max` or v1's `memory.limit_in_bytes`. `memory.high` is left out: work may go past it, only slowed and
 * reclaimed. Usage leaves out the inactive file cache, which the kernel takes back first, as MemAvailable does.
 * What cannot be read counts as no limit.
 */
export async function readCgroupLimits(read: (file: string) => Promise<string | null>, root = "/sys/fs/cgroup"): Promise<CgroupLimit[]> {
  const membership = await read("/proc/self/cgroup");
  if (membership === null) return [];
  const lines = membership.split("\n");
  const v1 = lines.find((line) => line.split(":")[1]?.split(",").includes("memory"));
  const v2 = lines.find((line) => line.startsWith("0::"));
  const layout =
    v1 !== undefined
      ? { base: join(root, "memory"), own: v1.split(":").slice(2).join(":"), limit: "memory.limit_in_bytes", usage: "memory.usage_in_bytes", inactive: "total_inactive_file" }
      : v2 !== undefined
        ? { base: root, own: v2.slice(3), limit: "memory.max", usage: "memory.current", inactive: "inactive_file" }
        : undefined;
  if (layout === undefined || !layout.own.startsWith("/")) return [];
  const limits: CgroupLimit[] = [];
  for (let level = layout.own; ; level = level.slice(0, Math.max(level.lastIndexOf("/"), 0)) || "/") {
    const dir = join(layout.base, level);
    // Never above the root: a level outside it is not this machine's to read.
    if (relative(layout.base, dir).startsWith("..")) break;
    const limit = parseLimit(await read(join(dir, layout.limit)));
    if (limit !== null) {
      const [usage, stat] = await Promise.all([read(join(dir, layout.usage)), read(join(dir, "memory.stat"))]);
      const inactive = Number(new RegExp(`^${layout.inactive} (\\d+)$`, "m").exec(stat ?? "")?.[1] ?? 0);
      limits.push({ limit, usage: Math.max(0, (parseLimit(usage) ?? 0) - inactive) });
    }
    if (level === "/") break;
  }
  return limits;
}

/**
 * The disk holding the state directory, as `df` counts it: used is every block taken, free what an ordinary
 * process may still write. Blocks kept for root count in neither.
 */
export async function readDisk(pierHome: string, deps: MachineReadingDeps = {}): Promise<MachineDiskReading | null> {
  const stats = await (deps.statfs ?? statfs)(pierHome);
  const block = stats.frsize !== undefined && stats.frsize > 0 ? stats.frsize : stats.bsize;
  const total = stats.blocks * block;
  const used = Math.max(0, stats.blocks - stats.bfree) * block;
  const free = stats.bavail * block;
  if (![total, used, free].every((n) => Number.isSafeInteger(n) && n >= 0) || total === 0 || used + free > total) return null;
  return { path: shownPath(pierHome, deps.home ?? homedir()), total, used, free };
}

/** `~/.pier` rather than the whole home directory's path. */
function shownPath(path: string, home: string): string {
  const inHome = relative(home, path);
  const shown = inHome === "" ? "~" : inHome.startsWith("..") || inHome.startsWith(sep) ? path : `~${sep}${inHome}`;
  return shown.slice(0, MACHINE_DISK_PATH_LIMIT);
}

function valid(memory: MachineMemoryReading): MachineMemoryReading | null {
  const { total, available } = memory;
  return Number.isSafeInteger(total) && Number.isSafeInteger(available) && total > 0 && available >= 0 && available <= total
    ? memory
    : null;
}
