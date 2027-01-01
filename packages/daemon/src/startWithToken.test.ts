import { spawn, type ChildProcess } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { fakeServer, type FakeServer } from "./link/testing.ts";
import { execSandboxAvailable } from "./runtime/execSandbox.ts";

const TOKEN = "made-up-for-this-daemon";

let home: string;
let server: FakeServer;
let daemon: ChildProcess | undefined;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "pier-start-with-token-"));
  server = await fakeServer();
});
afterEach(async () => {
  if (daemon !== undefined && daemon.exitCode === null && daemon.signalCode === null) {
    const gone = new Promise((resolve) => daemon?.once("exit", resolve));
    daemon.kill("SIGKILL");
    await gone;
  }
  daemon = undefined;
  await server.close();
  await rm(home, { recursive: true, force: true });
});

/** `pier daemon run` as a service or a person starts it, with `ps` and `git` that note what environment they were given. */
async function start(env: Record<string, string>): Promise<{ given: () => Promise<string>; log: () => string }> {
  const bin = join(home, "bin");
  const notes = join(home, "given.log");
  await mkdir(bin);
  for (const name of ["ps", "git"]) {
    // oxlint-disable-next-line no-await-in-loop
    await writeFile(join(bin, name), `#!/bin/sh\n{ echo "ran ${name}"; env; } >> '${notes}'\nPATH=/usr/bin:/bin exec ${name} "$@"\n`);
    // oxlint-disable-next-line no-await-in-loop
    await chmod(join(bin, name), 0o755);
  }
  const cliEntry = join(home, "pier.js");
  await writeFile(cliEntry, "");
  const script = join(home, "start.ts");
  await writeFile(
    script,
    `import { currentBuild } from ${JSON.stringify(new URL("./build.ts", import.meta.url).href)};\n` +
      `import { daemonCommand } from ${JSON.stringify(new URL("./command.ts", import.meta.url).href)};\n` +
      `process.exitCode = await daemonCommand(["run"], process.env, { build: { ...currentBuild(), cliEntry: ${JSON.stringify(cliEntry)} } });\n`,
  );
  let said = "";
  daemon = spawn(process.execPath, [script], {
    env: { PATH: [bin, "/usr/bin", "/bin"].join(delimiter), HOME: home, PIER_HOME: join(home, ".pier"), PIER_URL: server.url, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  for (const stream of [daemon.stdout, daemon.stderr]) stream?.on("data", (chunk: Buffer) => (said += chunk.toString()));
  await vi.waitFor(() => expect(server.frames().some(({ type }) => type === "runner:ready"), said).toBe(true), { timeout: 20_000, interval: 20 });
  return { given: () => readFile(notes, "utf8"), log: () => said };
}

describe("a daemon given its token by PIER_RUNNER_TOKEN", { timeout: 40_000 }, () => {
  it("signs in with it, passes it on to no process it starts, and says that no model is called", async () => {
    const { given, log } = await start({ PIER_RUNNER_TOKEN: TOKEN });
    expect(server.connections[0]?.authorization).toBe(`Bearer ${TOKEN}`);
    const noted = await given();
    expect(noted).toMatch(/^ran git$/m);
    expect(noted).toMatch(/^PIER_HOME=/m);
    expect(noted).not.toContain(TOKEN);
    expect(noted).not.toContain("PIER_RUNNER_TOKEN");
    if (execSandboxAvailable()) expect(log()).toContain("No model is called on this computer with pier exec");
  });

  it("says nothing of it with the token that login kept", async () => {
    await mkdir(join(home, ".pier"));
    await writeFile(join(home, ".pier", "runner.json"), JSON.stringify({ server_url: server.url, runner_name: "desk", runner_token: TOKEN }));
    const { given, log } = await start({});
    expect(server.connections[0]?.authorization).toBe(`Bearer ${TOKEN}`);
    expect(await given()).not.toContain(TOKEN);
    expect(log()).not.toContain("PIER_RUNNER_TOKEN");
  });
});
