/**
 * A write whose answer is lost (T-496, D-71 A7), on the path an agent's command takes: the built `pier`, the daemon's
 * loopback proxy, and a server that drops the connection after it has done the write, or breaks off its answer, or
 * drops it before. In T-492 `pier doc create` and `pier wake --in` failed so, both done, and sending them again would
 * have done them twice.
 * No database: it is in this suite because the suite builds the `pier` command.
 */

import { spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { startRunProxy, type RunProxy } from "../../packages/daemon/src/proxy/runProxy.ts";
import { writeRunAuthorization } from "../../packages/daemon/src/runs/runDirectory.ts";

const cliEntry = join(fileURLToPath(new URL("../..", import.meta.url)), "packages/cli/dist/pier.js");

/** What the server does with the next request: drop it after doing it, drop it before, or refuse it. */
let behaviour: "done, then dropped" | "done, answer broken off" | "dropped" | "refused" = "dropped";
const received: string[] = [];
const done: string[] = [];

let server: Server;
let serverUrl: string;
let proxy: RunProxy;
let home: string;
let env: NodeJS.ProcessEnv;

function pier(args: readonly string[]): Promise<{ code: number; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliEntry, ...args], { env, stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code: code ?? -1, stderr }));
  });
}

beforeAll(async () => {
  server = createServer((request, response) => {
    const what = `${request.method} ${request.url}`;
    received.push(what);
    if (behaviour === "dropped") {
      request.socket.destroy();
      return;
    }
    request.resume();
    request.on("end", () => {
      if (behaviour === "refused") {
        response.writeHead(409, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: { code: "CONVERSATION_ARCHIVED", message: "#old is archived." } }));
        return;
      }
      done.push(what);
      if (behaviour === "done, answer broken off") {
        response.writeHead(201, { "content-type": "application/json", "content-length": "200" });
        response.write("{");
        setTimeout(() => request.socket.destroy(), 20);
        return;
      }
      request.socket.destroy();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  serverUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  proxy = await startRunProxy({
    serverUrl,
    runnerToken: "runner",
    onFenced: () => undefined,
  });
  home = await mkdtemp(join(tmpdir(), "pier-lost-answer-"));
  await writeRunAuthorization(home, proxy.registerRun("run-1"));
  env = { PATH: process.env.PATH, HOME: home, PIER_PROXY_URL: proxy.url, PIER_STATE_DIR: home };
});

afterAll(async () => {
  await proxy.close();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  await rm(home, { recursive: true, force: true });
});

describe("a write whose answer was lost", () => {
  const cases = [
    { command: ["doc", "create", "A review", "--file", "/dev/null"], request: "POST /api/docs", look: "pier doc list" },
    { command: ["wake", "--in", "10m", "look at the review"], request: "POST /api/wakes", look: "pier wake list" },
  ] as const;

  for (const { command, request, look } of cases) {
    for (const way of ["done, then dropped", "done, answer broken off", "dropped"] as const) {
      it(`pier ${command.slice(0, 2).join(" ")}, ${way}: keeps the error and its exit code, and says where to look first`, async () => {
        behaviour = way;
        received.length = 0;
        done.length = 0;
        const { code, stderr } = await pier(command);
        expect(code).toBe(1);
        expect(stderr).toBe(
          `pier: The Pier server at ${serverUrl} ${way === "done, answer broken off" ? "broke off its answer" : "cannot be reached"}.\n` +
            `Whether it was done is not known: the request may have reached Pier before its answer was lost. Look before you try again: ${look}\n`,
        );
        // Sent once, never again by itself: whether it was done is the server's, as it was.
        expect(received).toEqual([request]);
        expect(done).toEqual(way === "dropped" ? [] : [request]);
      });
    }
  }

  it("not a refusal, which says why and changes nothing", async () => {
    behaviour = "refused";
    const { code, stderr } = await pier(["wake", "--in", "10m", "x"]);
    expect([code, stderr]).toEqual([1, "pier: #old is archived.\n"]);
  });

  it("not a read, whatever became of it", async () => {
    behaviour = "dropped";
    const { code, stderr } = await pier(["wake", "list"]);
    expect(code).toBe(1);
    expect(stderr).toBe(`pier: The Pier server at ${serverUrl} cannot be reached.\n`);
  });
});
