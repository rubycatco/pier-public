import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { holdingUpgradeLock, UpgradeRefusal } from "./upgradePorts.ts";
import { runnerDirectory } from "./versions.ts";

/** A process id no process has. */
const DEAD = 2_000_000_000;

let pierHome: string;
beforeEach(async () => {
  pierHome = await mkdtemp(join(tmpdir(), "pier-upgrade-lock-"));
});
afterEach(async () => {
  await rm(pierHome, { recursive: true, force: true });
});

const lockPath = (): string => join(runnerDirectory(pierHome), "upgrade.lock");

describe("the upgrade lock", () => {
  it("is held by one upgrade at a time, and let go when it ends", async () => {
    let inside = 0;
    const second = holdingUpgradeLock(pierHome, async () => {
      inside += 1;
      await sleep(50);
    });
    await sleep(10);
    await expect(holdingUpgradeLock(pierHome, async () => {})).rejects.toBeInstanceOf(UpgradeRefusal);
    await second;
    expect(inside).toBe(1);
    await expect(readFile(lockPath(), "utf8")).rejects.toThrow();
    await holdingUpgradeLock(pierHome, async () => {});
  });

  it("is taken over from an upgrade that died by one command at a time, when several find it together", async () => {
    await mkdir(runnerDirectory(pierHome), { recursive: true });
    await writeFile(lockPath(), `${DEAD}\n`);
    let inside = 0;
    let most = 0;
    const attempt = () =>
      holdingUpgradeLock(pierHome, async () => {
        inside += 1;
        most = Math.max(most, inside);
        await sleep(100);
        inside -= 1;
      }).then(
        () => "held",
        (error: unknown) => (error instanceof UpgradeRefusal ? "refused" : "failed"),
      );

    const outcomes = await Promise.all([attempt(), attempt(), attempt()]);

    // Never two inside at once; one that finds the lock taken over is refused, or takes it once it is let go.
    expect(most).toBe(1);
    expect(outcomes).toContain("held");
    expect(outcomes.every((outcome) => outcome !== "failed")).toBe(true);
  });
});
