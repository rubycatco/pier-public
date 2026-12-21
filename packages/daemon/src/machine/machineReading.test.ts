import { homedir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { daemonFrameSchema } from "@pier/shared/core";

import { boundByCgroups, memoryFromVmStat, parseMeminfo, readCgroupLimits, readDisk, createMachineReader, readMemory } from "./machineReading.ts";

const GIB = 1024 ** 3;

// From a 16 GB Mac mini (macOS 27) at work; Activity Monitor's Memory Used is app memory + wired + compressed.
const VM_STAT = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                                    12017.
Pages active:                                 365691.
Pages inactive:                               361191.
Pages speculative:                              4352.
Pages throttled:                                   0.
Pages wired down:                             131365.
Pages purgeable:                                1899.
"Translation faults":                    17823120406.
File-backed pages:                            212543.
Anonymous pages:                              518691.
Pages stored in compressor:                   268627.
Pages occupied by compressor:                 136445.
`;

const smallDisk = async () => ({ blocks: 10, bfree: 5, bavail: 5, bsize: 512 });

const files = (entries: Record<string, string>) => async (file: string): Promise<string | null> => entries[file] ?? null;

describe("memory", () => {
  it("on a Mac counts what Activity Monitor calls Memory Used, not only free pages", () => {
    const memory = memoryFromVmStat(VM_STAT, 16 * GIB);
    const used = (518_691 - 1_899 + 131_365 + 136_445) * 16_384;
    expect(memory).toEqual({ total: 16 * GIB, available: 16 * GIB - used });
    // 12 GiB in use, where free pages alone (0.2 GiB) would read as 15.8.
    expect(((memory?.total ?? 0) - (memory?.available ?? 0)) / GIB).toBeCloseTo(11.97, 2);
  });

  it("on a Mac reads nothing from output it does not know", async () => {
    expect(memoryFromVmStat("vm_stat: not today", 16 * GIB)).toBeNull();
    expect(memoryFromVmStat(VM_STAT.replace(/^Anonymous pages.*$/m, ""), 16 * GIB)).toBeNull();
    // A failed vm_stat is a failed reading: the server keeps the last one, rather than an os.freemem guess.
    expect(await readMemory({ platform: "darwin", vmStat: async () => null })).toBeNull();
  });

  it("on Linux takes MemAvailable, as free does", () => {
    expect(parseMeminfo("MemTotal:       16000000 kB\nMemFree:          200000 kB\nMemAvailable:    9000000 kB\n")).toEqual({
      total: 16_000_000 * 1024,
      available: 9_000_000 * 1024,
    });
    expect(parseMeminfo("MemTotal:       16000000 kB\n")).toBeNull();
  });

  it("in a container is bounded by the hard limits, not memory.high, counting what the whole cgroup uses", async () => {
    // A computer limited to 8 GiB, with a soft 4 GiB: it has 8 GiB, of which its cgroup uses 3 GiB (1 GiB more is
    // inactive file cache the kernel takes back first). The host has 62 GiB, 50 of them available.
    const read = files({
      "/proc/self/cgroup": "0::/pier/daemon\n",
      "/proc/meminfo": `MemTotal: ${62 * 1024 * 1024} kB\nMemAvailable: ${50 * 1024 * 1024} kB\n`,
      "/sys/fs/cgroup/pier/daemon/memory.max": "max\n",
      "/sys/fs/cgroup/pier/daemon/memory.high": `${4 * GIB}\n`,
      "/sys/fs/cgroup/pier/memory.max": `${8 * GIB}\n`,
      "/sys/fs/cgroup/pier/memory.current": `${4 * GIB}\n`,
      "/sys/fs/cgroup/pier/memory.stat": `anon ${3 * GIB}\ninactive_file ${1 * GIB}\n`,
    });
    expect(await readCgroupLimits(read)).toEqual([{ limit: 8 * GIB, usage: 3 * GIB }]);
    expect(await readMemory({ platform: "linux", readText: read })).toEqual({ total: 8 * GIB, available: 5 * GIB });
  });

  it("in a cgroup v1 container reads limit_in_bytes, and no limit as no limit", async () => {
    const read = files({
      "/proc/self/cgroup": "12:cpu,cpuacct:/x\n4:memory:/box\n0::/\n",
      "/sys/fs/cgroup/memory/box/memory.limit_in_bytes": `${2 * GIB}`,
      "/sys/fs/cgroup/memory/box/memory.usage_in_bytes": `${1 * GIB}`,
      "/sys/fs/cgroup/memory/memory.limit_in_bytes": "9223372036854771712",
    });
    expect(await readCgroupLimits(read)).toEqual([{ limit: 2 * GIB, usage: 1 * GIB }]);
    expect(await readCgroupLimits(files({}))).toEqual([]);
  });

  it("never shows more available than the room under a limit", () => {
    expect(boundByCgroups({ total: 16 * GIB, available: 10 * GIB }, [{ limit: 8 * GIB, usage: 9 * GIB }])).toEqual({ total: 8 * GIB, available: 0 });
  });
});

describe("disk", () => {
  it("counts used and free as df does, so that blocks kept for root are in neither", async () => {
    expect(await readDisk("/srv/pier", { statfs: async () => ({ blocks: 1_000, bfree: 300, bavail: 250, bsize: 4_096, frsize: 4_096 }), home: "/home/pier" })).toEqual({
      path: "/srv/pier",
      total: 1_000 * 4_096,
      used: 700 * 4_096,
      free: 250 * 4_096,
    });
  });

  it("names the state directory under home with a tilde", async () => {
    expect((await readDisk("/Users/me/.pier", { statfs: smallDisk, home: "/Users/me" }))?.path).toBe("~/.pier");
    expect((await readDisk("/Users/me2/.pier", { statfs: smallDisk, home: "/Users/me" }))?.path).toBe("/Users/me2/.pier");
  });

  it("is no reading when the disk cannot be read", async () => {
    const readMachine = createMachineReader({ platform: "darwin", vmStat: async () => null, macHardware: async () => null });
    const reading = await readMachine("/nowhere/at/all");
    expect(reading).toEqual({ memory: null, disk: null });
  });
});

const hardware = (machine_name: string, machine_model = "Mac16,10") => JSON.stringify({ SPHardwareDataType: [{ machine_name, machine_model }] });

describe("device category", () => {
  const mac = { platform: "darwin", statfs: smallDisk, vmStat: async () => null } as const;

  it.each([
    ["Mac mini", "mac_mini"], ["MacBook", "macbook"], ["MacBook Air", "macbook_air"], ["MacBook Pro", "macbook_pro"],
    ["iMac", null], ["Mac Studio", null], ["Mac Pro", null],
  ] as const)("reports only the category for %s on the first report", async (name, device) => {
    const read = createMachineReader({ ...mac, macHardware: async () => hardware(name) });
    expect(await read("/pier")).toEqual({ device, memory: null, disk: expect.any(Object) });
  });

  it("does not identify a virtual Mac as the host", async () => {
    const read = createMachineReader({ ...mac, macHardware: async () => hardware("Mac mini", "VirtualMac2,1") });
    expect((await read("/pier")).device).toBeNull();
  });

  it("retries only failed probes and keeps fresh readings independent of the probe", async () => {
    const outputs = [null, "invalid", "{}", hardware("Mac mini"), hardware("MacBook Air")];
    const read = createMachineReader({ ...mac, macHardware: async () => outputs.shift() ?? null });
    for (let i = 0; i < 3; i++) expect(await read("/pier")).toEqual({ memory: null, disk: expect.any(Object) });
    for (let i = 0; i < 2; i++) expect((await read("/pier")).device).toBe("mac_mini");
    expect(outputs).toHaveLength(1);
  });

  it.each([
    ["Google", "Google Compute Engine", "linux_cloud"], ["Amazon EC2", "m6i.large", "linux_cloud"],
    ["DigitalOcean", "Droplet", "linux_cloud"], ["Google", "Chromebook", "linux"],
    ["Microsoft Corporation", "Virtual Machine", "linux"], ["QEMU", "KVM", "linux"],
    ["VMware", "Virtual Machine", "linux"], ["innotek", "VirtualBox", "linux"], ["Xen", "HVM domU", "linux"],
    ["", "", "linux"],
  ] as const)("classifies Linux on %s / %s using only public fields", async (vendor, product, device) => {
    const paths: string[] = [];
    const readText = files({
      "/sys/class/dmi/id/sys_vendor": vendor + "\n",
      "/sys/class/dmi/id/product_name": product + "\n",
      "/sys/class/dmi/id/chassis_type": "1",
    });
    const read = createMachineReader({
      platform: "linux",
      statfs: smallDisk,
      readText: (file) => {
        if (file.startsWith("/sys/")) paths.push(file);
        return readText(file);
      },
    });
    expect((await read("/pier")).device).toBe(device);
    expect(paths).toEqual(["/sys/class/dmi/id/sys_vendor", "/sys/class/dmi/id/product_name"]);
  });

  it("reports Linux on WSL even when the host looks like a cloud VM", async () => {
    const read = createMachineReader({ platform: "linux", statfs: smallDisk, readText: files({
      "/proc/sys/kernel/osrelease": "5.15.153.1-microsoft-standard-WSL2", "/sys/class/dmi/id/sys_vendor": "Amazon EC2",
    }) });
    expect((await read("/pier")).device).toBe("linux");
  });
});

describe("on this machine", () => {
  it("reads what the server accepts", async () => {
    const reading = await createMachineReader()(join(homedir()));
    if (process.platform === "darwin" || process.platform === "linux") expect(reading.memory).not.toBeNull();
    expect(reading.disk).not.toBeNull();
    expect(daemonFrameSchema.safeParse({ type: "runner:machine", ...reading }).success).toBe(true);
  });
});
