/**
 * The computer list and details panel share the same memory and disk readings.
 *
 * Memory is counted in units of 1024³ bytes and disk in units of 10⁹, each called GB, as Activity Monitor and Finder
 * show them on a Mac: a 16 GB Mac reads 16 GB, a 500 GB disk about 494 GB.
 */

import { MACHINE_REPORT_INTERVAL_MS, type RunnerDto } from "@pier/shared/protocol";

import { readAgo } from "../agents/runtimeUsage.ts";

/** Below this share left, a reading that is still current is shown in amber. */
export const MACHINE_LOW_SHARE = 0.1;

/** A reading older than this, or from a computer offline now, is no longer current: it is not colored. */
export const MACHINE_CURRENT_MS = 3 * MACHINE_REPORT_INTERVAL_MS;

export interface ComputerMachineItem {
  readonly kind: "memory" | "disk";
  readonly label: string;
  readonly value: string;
  readonly usedRatio: number;
  readonly current: boolean;
  /** `Memory 8.9 / 16 GB`, `Disk 195 / 494 GB, 299 GB free`. */
  readonly text: string;
  /** Less than `MACHINE_LOW_SHARE` left, read recently from a computer online now. */
  readonly low: boolean;
  /** `Updated 3 min ago`. */
  readonly updated: string;
  /** What is counted, and when it was read. */
  readonly title: string;
}

export interface ComputerMachineView {
  readonly items: readonly ComputerMachineItem[];
  /** Set when every item was updated alike: shown once after them rather than after each. */
  readonly updated: string | null;
}

/** Nothing when its daemon never read either, such as one too old to report them. */
export function describeComputerMachine(
  runner: Pick<RunnerDto, "online" | "machine">,
  now: Date,
  formatWhen: (iso: string) => string,
): ComputerMachineView | null {
  const { memory, disk } = runner.machine;
  const isCurrent = (readAt: string): boolean => runner.online && now.getTime() - Date.parse(readAt) <= MACHINE_CURRENT_MS;
  const items: ComputerMachineItem[] = [];
  if (memory !== null) {
    const used = memory.total - memory.available;
    items.push({
      kind: "memory",
      label: "Memory",
      value: pair(used, memory.total, GIB),
      usedRatio: used / memory.total,
      current: isCurrent(memory.read_at),
      text: `Memory ${pair(used, memory.total, GIB)}`,
      low: isCurrent(memory.read_at) && memory.available < MACHINE_LOW_SHARE * memory.total,
      updated: `Updated ${readAgo(memory.read_at, now)}`,
      title: `Memory in use of the total: ${bytes(memory.available, GIB)} is still available. Read ${formatWhen(memory.read_at)}.`,
    });
  }
  if (disk !== null) {
    // As `df` counts it: blocks kept for root are in neither, so the share left is of what may be written.
    const writable = disk.used + disk.free;
    items.push({
      kind: "disk",
      label: writable ? `Disk ${Math.round(disk.used / writable * 100)}%` : "Disk",
      value: `${bytes(disk.free, GB)} free`,
      usedRatio: writable ? disk.used / writable : 0,
      current: isCurrent(disk.read_at),
      text: `Disk ${pair(disk.used, disk.total, GB)}, ${bytes(disk.free, GB)} free`,
      low: isCurrent(disk.read_at) && disk.free < MACHINE_LOW_SHARE * writable,
      updated: `Updated ${readAgo(disk.read_at, now)}`,
      title: `The disk holding ${disk.path}: used of the total, and free for new files. Read ${formatWhen(disk.read_at)}.`,
    });
  }
  if (items.length === 0) return null;
  const shared = items.every((item) => item.updated === items[0]?.updated) ? (items[0]?.updated ?? null) : null;
  return { items, updated: shared };
}

const GIB = 1024 ** 3;
const GB = 1000 ** 3;

/** `8.9 / 16 GB`: both in the unit the total takes. */
function pair(part: number, total: number, gb: number): string {
  const unit = unitOf(total, gb);
  return `${number(part / unit.size)} / ${number(total / unit.size)} ${unit.name}`;
}

/** `7.1 GB`, `512 MB`, `1.2 TB`. */
function bytes(value: number, gb: number): string {
  const unit = unitOf(value, gb);
  return `${number(value / unit.size)} ${unit.name}`;
}

function unitOf(value: number, gb: number): { readonly size: number; readonly name: string } {
  const step = gb === GIB ? 1024 : 1000;
  if (value >= gb * step) return { size: gb * step, name: "TB" };
  if (value >= gb) return { size: gb, name: "GB" };
  return { size: gb / step, name: "MB" };
}

/** One decimal below 100, none from there: `8.9`, `16`, `494`. */
function number(value: number): string {
  const rounded = value < 99.95 ? Math.round(value * 10) / 10 : Math.round(value);
  return rounded.toLocaleString("en", { maximumFractionDigits: 1 });
}
