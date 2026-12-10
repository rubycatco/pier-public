import { describe, expect, it } from "vitest";

import type { RunnerDto } from "@pier/shared/protocol";

import { describeComputerMachine } from "./computerMachine.ts";

const GIB = 1024 ** 3;
const GB = 1000 ** 3;
const at = (hhmm: string): string => `2026-12-10T${hhmm}:00.000Z`;
const hhmm = (iso: string): string => iso.slice(11, 16);

const memory = (readAt: string, available = 7.1 * GIB) => ({ total: 16 * GIB, available, read_at: readAt });
const disk = (readAt: string, free = 299 * GB) => ({ path: "~/.pier", total: 494 * GB, used: 494 * GB - free, free, read_at: readAt });

const runner = (machine: RunnerDto["machine"], online = true): Pick<RunnerDto, "online" | "machine"> => ({ online, machine });

describe("describeComputerMachine", () => {
  it("shows nothing for a daemon that never reported", () => {
    expect(describeComputerMachine(runner({ memory: null, disk: null }), new Date(at("10:00")), hhmm)).toBeNull();
  });

  it("words memory in 1024-based GB and disk in 1000-based GB, with one shared update time", () => {
    const view = describeComputerMachine(runner({ memory: memory(at("10:00")), disk: disk(at("10:00")) }), new Date(at("10:01")), hhmm);
    expect(view).toEqual({
      items: [
        expect.objectContaining({ kind: "memory", text: "Memory 8.9 / 16 GB", low: false, updated: "Updated 1 min ago" }),
        expect.objectContaining({ kind: "disk", text: "Disk 195 / 494 GB, 299 GB free", low: false, updated: "Updated 1 min ago" }),
      ],
      updated: "Updated 1 min ago",
    });
    expect(view?.items[0]?.title).toBe("Memory in use of the total: 7.1 GB is still available. Read 10:00.");
    expect(view?.items[1]?.title).toContain("The disk holding ~/.pier");
  });

  it("keeps each reading's own time once one of them failed, after the computer went offline", () => {
    // 10:00 both read; 10:01 only the disk (memory failed and kept its 10:00 reading); then the computer went away.
    const view = describeComputerMachine(runner({ memory: memory(at("10:00")), disk: disk(at("10:01")) }, false), new Date(at("12:01")), hhmm);
    expect(view?.updated).toBeNull();
    expect(view?.items.map((item) => [item.text, item.updated])).toEqual([
      ["Memory 8.9 / 16 GB", "Updated 2 h 1 min ago"],
      ["Disk 195 / 494 GB, 299 GB free", "Updated 2 h ago"],
    ]);
    expect(view?.items[0]?.title).toContain("Read 10:00.");
    expect(view?.items[1]?.title).toContain("Read 10:01.");
  });

  it("shows only the reading that ever succeeded", () => {
    const view = describeComputerMachine(runner({ memory: null, disk: disk(at("10:00")) }), new Date(at("10:00")), hhmm);
    expect(view?.items.map((item) => item.kind)).toEqual(["disk"]);
    expect(view?.updated).toBe("Updated just now");
  });

  it("colors less than 10% left only while the reading is current", () => {
    const tight = { memory: memory(at("10:00"), 1 * GIB), disk: disk(at("10:00"), 40 * GB) };
    const lowOf = (online: boolean, now: string): boolean[] =>
      describeComputerMachine(runner(tight, online), new Date(at(now)), hhmm)?.items.map((item) => item.low) ?? [];
    expect(lowOf(true, "10:02")).toEqual([true, true]);
    // Offline, or not updated for three report intervals: no longer what the computer has now.
    expect(lowOf(false, "10:02")).toEqual([false, false]);
    expect(lowOf(true, "10:04")).toEqual([false, false]);
    // 10% exactly is not low.
    const edge = { memory: memory(at("10:00"), 1.6 * GIB), disk: disk(at("10:00"), 49.4 * GB) };
    expect(describeComputerMachine(runner(edge), new Date(at("10:00")), hhmm)?.items.map((item) => item.low)).toEqual([false, false]);
  });

  it("counts the disk's share left of what may be written, leaving reserved blocks out", () => {
    // 100 GB disk, 5 GB reserved for root: 86 used, 9 free is 9.5% of the 95 that may be written.
    const reserved = { path: "/data/pier", total: 100 * GB, used: 86 * GB, free: 9 * GB, read_at: at("10:00") };
    const view = describeComputerMachine(runner({ memory: null, disk: reserved }), new Date(at("10:00")), hhmm);
    expect(view?.items[0]).toMatchObject({ text: "Disk 86 / 100 GB, 9 GB free", low: true });
  });

  it("switches units for small and large amounts", () => {
    const big = { path: "~/.pier", total: 2 * 1000 * GB, used: 1500 * GB, free: 500 * GB, read_at: at("10:00") };
    const small = { total: 512 * 1024 ** 2, available: 128 * 1024 ** 2, read_at: at("10:00") };
    const view = describeComputerMachine(runner({ memory: small, disk: big }), new Date(at("10:00")), hhmm);
    expect(view?.items.map((item) => item.text)).toEqual(["Memory 384 / 512 MB", "Disk 1.5 / 2 TB, 500 GB free"]);
  });
});
