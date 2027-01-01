import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

const cli = fileURLToPath(new URL("./pier.ts", import.meta.url));
const GRANT = { wake_depth: 1, set_seq: 4 };

describe("pier bg --wake", () => {
  let close: () => Promise<void>;
  let env: NodeJS.ProcessEnv;
  /** What the daemon was asked, and whether it knows of `wake`. */
  let asked: Record<string, unknown>[];
  let knows: boolean;

  let directory: string;
  beforeEach(async () => {
    directory = mkdtempSync(join(tmpdir(), "pier-bg-"));
    writeFileSync(join(directory, "authorization"), "Authorization: Bearer a-run-token-for-tests\n");
    asked = [];
    knows = true;
    const server = createServer((request, response) => {
      let text = "";
      request.on("data", (chunk: Buffer) => (text += chunk.toString("utf8")));
      request.on("end", () => {
        const body = JSON.parse(text) as Record<string, unknown>;
        asked.push(body);
        const entry = { id: "p1", name: body.name, agent_handle: "keel", command: body.command, cwd: body.cwd, pid: 4242, started_at: "2026-12-05T12:00:00.000Z", log_path: "/x/check.log" };
        const started = knows && body.wake !== undefined ? { ...entry, wake: GRANT } : entry;
        response.writeHead(201, { "content-type": "application/json" });
        response.end(JSON.stringify({ process: started, processes: [started] }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    env = { PATH: process.env.PATH, PIER_PROXY_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, PIER_STATE_DIR: directory, PIER_RUN_ID: "5e000000-0000-4000-8000-00000000000a" };
    close = () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      });
  });
  afterEach(async () => {
    await close();
    rmSync(directory, { recursive: true, force: true });
  });

  const pier = (...args: string[]) =>
    new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn(process.execPath, [cli, ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
      child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
      child.on("error", reject);
      child.on("close", (code) => resolve({ code, stdout, stderr }));
    });

  it("passes on what to come back for, and says that Pier wakes the agent, or that nothing will", async () => {
    const [woken, plain, empty] = await Promise.all([
      pier("bg", "check", "--wake", " rerun what failed ", "--", "pnpm", "check", "--wake"),
      pier("bg", "web", "--", "pnpm", "dev"),
      pier("bg", "check", "--wake", " ", "--", "pnpm", "check"),
    ]);
    expect(asked).toHaveLength(2);
    expect(asked).toContainEqual(expect.objectContaining({ name: "check", command: ["pnpm", "check", "--wake"], wake: "rerun what failed" }));
    expect(asked.find(({ name }) => name === "web")).not.toHaveProperty("wake");
    expect(woken.stdout).toContain("Pier wakes you here when it ends");
    expect(plain.stdout).toContain("It keeps running after this Run ends");
    expect(empty).toMatchObject({ code: 2, stdout: "" });
    expect(empty.stderr).toContain("Say what to come back for");

    // A Run that began before its daemon was upgraded starts the command and drops what it does not know.
    knows = false;
    const older = await pier("bg", "check", "--wake", "rerun what failed", "--", "pnpm", "check");
    expect(older.stdout).toContain("NOTHING WAKES YOU when it ends");
    expect(older.stdout).not.toContain("Pier wakes you here");
  });
});
