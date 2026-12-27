import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

import { enter } from "./slots.ts";

const stop = async (child: ChildProcess) => {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit");
  child.kill("SIGKILL");
  await exited;
};
const message = (child: ChildProcess) => once(child, "message").then(([text]) => text as string);

it("shares two slots across processes, names their holders and survives a killed waiter and holder", async () => {
  const directory = mkdtempSync(join(tmpdir(), "pier-slots-"));
  const children: ChildProcess[] = [];
  const run = (name: string) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", `
      import { enter } from ${JSON.stringify(new URL("./slots.ts", import.meta.url).href)}
      console.error = message => process.send(message)
      const slot = await enter(process.cwd(), process.argv[1], false)
      process.on("message", () => slot.leave())
      process.send("running")
    `, name], { cwd: directory, stdio: ["ignore", "ignore", "inherit", "ipc"] });
    children.push(child);
    return child;
  };
  try {
    const first = run("T-1");
    const second = run("T-2");
    expect(await Promise.all([message(first), message(second)])).toEqual(["running", "running"]);
    const third = run("T-3");
    const waiting = await message(third);
    expect(waiting).toContain(`T-1 (PID ${first.pid})`);
    expect(waiting).toContain(`T-2 (PID ${second.pid})`);
    const retry = await enter(directory, "retry", true);
    expect(retry.occupied).toHaveLength(2);
    retry.leave();
    await stop(third);

    const fourth = run("T-4");
    expect(await message(fourth)).toContain("Waiting");
    const resumed = message(fourth);
    await stop(first);
    expect(await resumed).toBe("running");
  } finally {
    await Promise.all(children.map(stop));
    rmSync(directory, { recursive: true, force: true });
  }
}, 30_000);
