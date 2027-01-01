import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { LOCAL_BACKGROUND_PATHS } from "@pier/shared/protocol";

import { heldTurns, scriptedDriver } from "../../runtime/testing.ts";
import { authorizationOf } from "../../testing.ts";
import { HOST_PROTOCOLS, line, readMessages, type FromProcess, type ProcessCall, type RunProcessRecord } from "./hostProtocol.ts";
import { processRecordPath, startRunProcess, type RunProcess } from "./runProcess.ts";

const RUN_ID = "5e000000-0000-4000-8000-0000000000b1";

let home: string;
let running: RunProcess | undefined;
const daemons: Socket[] = [];

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "pier-run-process-"));
});
afterEach(async () => {
  for (const socket of daemons.splice(0)) socket.destroy();
  await running?.terminate();
  running = undefined;
  await rm(home, { recursive: true, force: true });
});

/** What `answer` gives for a call the daemon does not answer. */
const NO_ANSWER = Symbol("no answer");

/**
 * Connects to the Run's process as a daemon does, and says hello: what it hears from then on. With `answer`, it
 * answers each call the process makes.
 */
async function asDaemon(record: RunProcessRecord, answer?: (call: ProcessCall) => unknown): Promise<{ socket: Socket; heard: FromProcess[] }> {
  const socket = connect(record.port, "127.0.0.1");
  daemons.push(socket);
  socket.on("error", () => undefined);
  const heard: FromProcess[] = [];
  readMessages<FromProcess>(
    socket,
    (message) => {
      heard.push(message);
      if (answer === undefined || message.type !== "call") return;
      const value = answer(message.call);
      if (value !== NO_ANSWER) socket.write(line({ type: "answer", id: message.id, ok: true, value: value ?? null }));
    },
    () => socket.destroy(),
  );
  await new Promise<void>((resolve) => socket.once("connect", resolve));
  socket.write(line({ type: "hello", secret: record.secret, protocols: HOST_PROTOCOLS, version: "test" }));
  await vi.waitFor(() => expect(heard.some((message) => message.type === "hello")).toBe(true));
  return { socket, heard };
}

type Hello = Extract<FromProcess, { type: "hello" }>;
const helloOf = (heard: FromProcess[]): Hello | undefined => heard.find((message): message is Hello => message.type === "hello");

describe("a Run's process (T-1138)", () => {
  it("answers a call only to the daemon that asked it, not to one connected since, which numbers its calls anew", async () => {
    let load!: () => void;
    const loading = new Promise<void>((resolve) => (load = resolve));
    // Made by the daemon before it starts the process.
    await mkdir(join(home, "runs", RUN_ID), { recursive: true });
    running = await startRunProcess({
      config: {
        serverUrl: "http://127.0.0.1:1",
        runnerToken: "pier_rnr_example",
        pierHome: home,
        cliEntry: join(home, "pier.js"),
        version: "test",
        server: null,
        spec: { runId: RUN_ID, runtime: "claude", handle: "ada", agentDir: join(home, "agents", "ada") },
      },
      loadDriver: async () => {
        await loading;
        return scriptedDriver(() => Promise.resolve());
      },
      onExit: () => undefined,
    });
    const record = JSON.parse(await readFile(processRecordPath(home, RUN_ID), "utf8")) as RunProcessRecord;

    // The daemon that asks for the start goes while the runtime still loads.
    const before = await asDaemon(record);
    before.socket.write(line({ type: "call", id: 1, call: { kind: "start" } }));
    await sleep(50);
    before.socket.destroy();
    const next = await asDaemon(record);

    load();
    await vi.waitFor(() => expect(next.heard.some((message) => message.type === "state" && message.state.started)).toBe(true));
    await sleep(100);
    expect(next.heard.filter((message) => message.type === "answer")).toEqual([]);
  });

  it("tells the next daemon in its hello of each turn under way, as far as the agent's memory goes", async () => {
    const agentDir = join(home, "agents", "ada");
    await mkdir(agentDir, { recursive: true });
    await mkdir(join(home, "runs", RUN_ID), { recursive: true });
    const runtime = heldTurns();
    running = await startRunProcess({
      config: {
        serverUrl: "http://127.0.0.1:1",
        runnerToken: "pier_rnr_example",
        pierHome: home,
        cliEntry: join(home, "pier.js"),
        version: "test",
        server: null,
        spec: { runId: RUN_ID, runtime: "claude", handle: "ada", agentDir },
        memoryTidyRestMs: 500,
      },
      loadDriver: () => Promise.resolve(runtime.driver),
      onExit: () => undefined,
    });
    const record = JSON.parse(await readFile(processRecordPath(home, RUN_ID), "utf8")) as RunProcessRecord;
    // The memory is due to be tidied once the session has been at rest a while.
    let tidyDue = true;
    const answer = (call: ProcessCall): unknown => {
      if (call.kind === "memory" && call.method === "takeMaintenance" && tidyDue) {
        tidyDue = false;
        return { text: "<memory-tidy>Tidy your memory.</memory-tidy>", note: "the-tidy" };
      }
      if (call.kind === "memory" && (call.method === "indexBlock" || call.method === "updateBlockFor")) return { text: "" };
      return call.kind === "debug_errors" ? [] : null;
    };

    const first = await asDaemon(record, answer);
    expect(helloOf(first.heard)?.memory_turns).toEqual([]);
    first.socket.write(line({ type: "call", id: 1, call: { kind: "start" } }));
    await vi.waitFor(() => expect(first.heard).toContainEqual({ type: "answer", id: 1, ok: true, value: null }));
    first.socket.write(line({ type: "call", id: 2, call: { kind: "deliver", delivery: { text: "hello", urgent: true, deliverySeq: 1 }, shows: [] } }));
    await runtime.untilTurn(1);
    const seen = await vi.waitFor(() => {
      const found = first.heard.find((message) => message.type === "call" && message.call.kind === "memory" && message.call.method === "markSeen");
      expect(found).toBeDefined();
      return found as Extract<FromProcess, { type: "call" }> & { call: Extract<ProcessCall, { kind: "memory" }> };
    });
    const sessionId = seen.call.args[0] as string;

    // The daemon goes mid-turn: the next one hears of the turn.
    first.socket.destroy();
    const next = await asDaemon(record, answer);
    expect(helloOf(next.heard)?.memory_turns).toEqual([{ handle: "ada", directory: agentDir, session_id: sessionId, tidying: false }]);

    // Once the turn has ended, the one after does not.
    runtime.finishTurn();
    await vi.waitFor(() => expect(next.heard.some((message) => message.type === "call" && message.call.kind === "memory" && message.call.method === "afterTurn")).toBe(true));
    next.socket.destroy();
    const last = await asDaemon(record, answer);
    expect(helloOf(last.heard)?.memory_turns).toEqual([]);

    // A tidy the runtime took is told as one.
    await runtime.untilTurn(2);
    await vi.waitFor(() => expect(last.heard.some((message) => message.type === "call" && message.call.kind === "memory_settle")).toBe(true));
    last.socket.destroy();
    const afterTidy = await asDaemon(record, answer);
    expect(helloOf(afterTidy.heard)?.memory_turns).toEqual([{ handle: "ada", directory: agentDir, session_id: sessionId, tidying: true }]);
  });
});

/** A Run at work, and `pier bg` as its agent runs it. `starts` holds what each daemon was asked to start; none answers. */
async function atWork() {
  const agentDir = join(home, "agents", "ada");
  await mkdir(agentDir, { recursive: true });
  await mkdir(join(home, "runs", RUN_ID), { recursive: true });
  const runtime = heldTurns();
  let exited = false;
  running = await startRunProcess({
    config: {
      serverUrl: "http://127.0.0.1:1",
      runnerToken: "pier_rnr_example",
      pierHome: home,
      cliEntry: join(home, "pier.js"),
      version: "test",
      server: null,
      spec: { runId: RUN_ID, runtime: "claude", handle: "ada", agentDir },
    },
    loadDriver: () => Promise.resolve(runtime.driver),
    onExit: () => (exited = true),
  });
  const record = JSON.parse(await readFile(processRecordPath(home, RUN_ID), "utf8")) as RunProcessRecord;
  const starts: string[] = [];
  const daemon = () =>
    asDaemon(record, (call) => {
      if (call.kind === "bg_start") {
        starts.push(call.request.name);
        return NO_ANSWER;
      }
      return call.kind === "memory" && (call.method === "indexBlock" || call.method === "updateBlockFor") ? { text: "" } : null;
    });
  const first = await daemon();
  first.socket.write(line({ type: "call", id: 1, call: { kind: "start" } }));
  await vi.waitFor(() => expect(first.heard).toContainEqual({ type: "answer", id: 1, ok: true, value: null }));
  first.socket.write(line({ type: "call", id: 2, call: { kind: "deliver", delivery: { text: "serve it", urgent: true, deliverySeq: 1 }, shows: [] } }));
  const { env } = (await runtime.untilTurn(1)).options;
  const start = async (name: string): Promise<{ status: number; error: { code: string; message: string } }> => {
    const response = await fetch(`${env?.PIER_PROXY_URL}${LOCAL_BACKGROUND_PATHS.start}`, {
      method: "POST",
      headers: { authorization: authorizationOf(env), "content-type": "application/json" },
      body: JSON.stringify({ name, command: ["true"], cwd: home }),
    });
    return { status: response.status, ...((await response.json()) as { error: { code: string; message: string } }) };
  };
  return { daemon, first, starts, start, exited: () => exited };
}

describe("a background process asked of a daemon that goes (T-1598)", () => {
  it("is not asked of the next one, and is said to be unknown, as one that was never asked still is", async () => {
    const { daemon, first, starts, start } = await atWork();
    const asked = start("serve");
    await vi.waitFor(() => expect(starts).toEqual(["serve"]));

    first.socket.destroy();
    // Said at once, with no daemon there; the code is what has `pier` add to look at `pier bg list` first.
    const answer = await asked;
    expect(answer).toMatchObject({ status: 502, error: { code: "SERVER_UNREACHABLE" } });
    expect(answer.error.message).toContain(join(home, "bg", "ada", "serve.log"));

    // No daemon has heard of this one: it waits for the next.
    void start("worker").catch(() => undefined);
    await sleep(100);
    await daemon();
    await vi.waitFor(() => expect(starts).toContain("worker"));
    expect(starts).toEqual(["serve", "worker"]);
  });

  it("is not asked again either of a daemon that connects before the connection to the last is seen to close", async () => {
    const { daemon, first, starts, start } = await atWork();
    const asked = start("serve");
    await vi.waitFor(() => expect(starts).toEqual(["serve"]));

    // The first one's connection is still open as this one says hello: the process closes it only then.
    expect(first.socket.destroyed).toBe(false);
    await daemon();
    expect(await asked).toMatchObject({ status: 502, error: { code: "SERVER_UNREACHABLE" } });
    await sleep(100);
    expect(starts).toEqual(["serve"]);
  });
});
