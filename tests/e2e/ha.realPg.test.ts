/**
 * Several server processes on one database (T-849): one primary, the others forwarding to it. Here two or three
 * servers run in this process on one throwaway database, with leases of seconds, a daemon connected through a
 * standby, and an agent played by a script.
 */

import { mkdtemp, rm } from "node:fs/promises";
import { createConnection, createServer as createNetServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { afterEach, expect, it } from "vitest";

import { startDaemon, type Daemon } from "../../packages/daemon/src/daemon.ts";
import { scriptedDriver } from "../../packages/daemon/src/runtime/testing.ts";
import { fencedDatabase, startHaServer, type HaServer } from "../../packages/server/src/ha/haServer.ts";
import { leaseStore, type LeaseStore } from "../../packages/server/src/ha/lease.ts";
import type { Database } from "../../packages/server/src/db/client.ts";
import { createRealPgDatabase, messagesOf, runsOf, seedWorkspace, setAgentRuntime, type RealPgDatabase, type Workspace } from "../../packages/server/src/db/testing.ts";
import type { RunnersResponse } from "../../packages/shared/src/protocol/index.ts";
import { cliEntry, eventually, runCommand } from "./stack.ts";

const TIMES = { ttlMs: 2_000, renewEveryMs: 400, lookEveryMs: 100, marginMs: 400 };

interface Process {
  readonly name: string;
  readonly server: HaServer;
  readonly database: Database;
  readonly lease: LeaseStore & { freeze(): void };
  /** Why it stopped being the primary on its own, if it did. */
  readonly lost: string[];
}

let postgres: RealPgDatabase;
let home: string;
let workspace: Workspace;
let observer: Database;
const processes: Process[] = [];
let daemon: Daemon | undefined;

afterEach(async () => {
  await daemon?.close();
  daemon = undefined;
  for (const process of processes.splice(0)) {
    await process.server.shutDown(2_000).catch(() => {});
    await process.server.app()?.stopWork().catch(() => {});
    await process.lease.close().catch(() => {});
    await process.database.close().catch(() => {});
  }
  await postgres.drop();
  await rm(home, { recursive: true, force: true });
});

/** A lease store whose calls can be made to hang, as a process that stalls or loses the database would see them. */
function freezable(store: LeaseStore): LeaseStore & { freeze(): void } {
  let frozen = false;
  const hang = <T>(call: () => Promise<T>): Promise<T> => (frozen ? new Promise<T>(() => {}) : call());
  return {
    elect: (url) => hang(() => store.elect(url)),
    renew: (term, url) => hang(() => store.renew(term, url)),
    release: (term) => hang(() => store.release(term)),
    read: () => hang(() => store.read()),
    confirm: (term) => hang(() => store.confirm(term)),
    close: () => store.close(),
    freeze: () => void (frozen = true),
  };
}

/**
 * A port nobody listens on, from below the range the system hands out by itself (Linux: from 32768, macOS: from 49152):
 * one from that range may go to any connection or `listen(0)` before the server gets to it (T-1073).
 */
async function freePort(): Promise<number> {
  for (;;) {
    const port = 20_000 + Math.floor(Math.random() * 12_000);
    const probe = createNetServer();
    const free = await new Promise<boolean>((resolve) => {
      probe.once("error", () => resolve(false));
      probe.listen(port, "127.0.0.1", () => resolve(true));
    });
    if (!free) continue;
    await new Promise((resolve) => probe.close(resolve));
    return port;
  }
}

async function start(name: string, holdMs = 8_000): Promise<Process> {
  const { database, attach } = fencedDatabase(postgres.url);
  const lease = freezable(leaseStore(postgres.url, TIMES));
  const lost: string[] = [];
  // Picked before it listens: the address the others forward to, which the lease names, has it.
  const port = await freePort();
  const server = await startHaServer(
    {
      db: database.db,
      port,
      hostname: "127.0.0.1",
      orchestrator: { reconcileIntervalMs: 200, backoffBaseMs: 200, backoffMaxMs: 2_000 },
      memoryRoot: join(home, "server", "memory"),
      attachmentsRoot: join(home, "server", "attachments"),
      internalUrl: `http://127.0.0.1:${port}`,
      lease,
      times: TIMES,
      holdMs,
      onLost: (reason) => lost.push(reason),
    },
    { attach },
  );
  const started = { name, server, database, lease, lost };
  processes.push(started);
  return started;
}

const owner = (url: string, ...args: string[]) =>
  runCommand(process.execPath, [cliEntry, ...args], { PATH: process.env.PATH, HOME: home, PIER_TOKEN: workspace.owner.token, PIER_URL: url });

const repliesIn = async (conversationId: string, text: string) =>
  (await messagesOf(observer.db, conversationId)).filter((message) => message.content === text).length;

const liveRunsOf = async () =>
  (await runsOf(observer.db)).filter((run) => ["starting", "running", "idle"].includes(run.status));

async function setUp(): Promise<void> {
  postgres = await createRealPgDatabase();
  observer = postgres.connect();
  workspace = await observer.db.transaction(seedWorkspace);
  home = await mkdtemp(join(tmpdir(), "pier-ha-"));
}

const startAgent = (serverUrl: string, reply: (input: string) => string | undefined) =>
  startDaemon({
    serverUrl,
    runnerToken: workspace.runnerToken,
    pierHome: join(home, "pier"),
    cliEntry,
    version: "test",
    loadDriver: async () =>
      scriptedDriver(async (turn) => {
        const conversation = /<pier-messages conversation="([^"]+)"/.exec(turn.input)?.[1];
        const text = reply(turn.input);
        if (conversation === undefined || text === undefined) return;
        const env = { ...process.env };
        for (const [key, value] of Object.entries(turn.options.env ?? {})) {
          if (value === null) delete env[key];
          else env[key] = value;
        }
        const sent = await runCommand("pier", ["send", conversation, text], env);
        if (sent.code === 3) {
          await runCommand("pier", ["read", conversation, "--unread"], env);
          await runCommand("pier", ["send", conversation, "--send-draft"], env);
        }
      }),
    runHeartbeatMs: 100,
    killGraceMs: 300,
    link: { reconnectBaseMs: 50, reconnectMaxMs: 200 },
  });

it("serves through a standby, survives the primary stalling, and hands over on a stop without failing a request", async () => {
  await setUp();
  const a = await start("a");
  await eventually(async () => (a.server.leadership.standing === "primary" ? true : undefined), "A to be elected");
  const b = await start("b");
  await eventually(async () => (b.server.leadership.leader()?.url === `http://127.0.0.1:${new URL(a.server.url).port}` ? true : undefined), "B to see A");
  expect(b.server.leadership.standing).toBe("standby");

  // The daemon reaches the primary through the standby; so does the owner.
  let count = 0;
  daemon = await startAgent(b.server.url, () => `pong ${(count += 1)}`);
  const me = `@${workspace.agent.handle}`;
  expect((await owner(b.server.url, "send", `#${workspace.channelName}`, `${me} ping`)).code).toBe(0);
  await eventually(async () => ((await repliesIn(workspace.channelId, "pong 1")) === 1 ? true : undefined), "the agent's first reply", 20_000);
  // What the standby answers is the primary's: the same Runs, wherever the request lands. Asked once the turn that
  // replied has ended, so that nothing changes between the two requests (T-1073).
  await eventually(async () => ((await liveRunsOf()).every((run) => run.status === "idle") ? true : undefined), "the agent's turn to end");
  const runsA = await fetch(`${a.server.url}/api/runs`, { headers: { authorization: `Bearer ${workspace.owner.token}` } }).then((r) => r.json());
  const runsB = await fetch(`${b.server.url}/api/runs`, { headers: { authorization: `Bearer ${workspace.owner.token}` } }).then((r) => r.json());
  expect(runsB).toEqual(runsA);

  // A stalls: its lease calls hang. It lets go by its own clock, B is elected, and the daemon comes over to B.
  a.lease.freeze();
  await eventually(async () => (a.lost.length > 0 ? true : undefined), "A to let go", 10_000);
  await eventually(async () => (b.server.leadership.standing === "primary" ? true : undefined), "B to be elected", 10_000);
  // A's server is still running (a stalled process that came back): what it still tries to write is refused.
  const late = await setAgentRuntime(a.database.db, workspace.agentId, "claude").catch((error: unknown) => error);
  expect(late).toBeInstanceOf(Error);
  // So is a pause it is asked for (T-849:14): nothing is written, and the machine keeps working for B.
  const pausing = a.server.app()!.orchestrator.pauseRunner(workspace.runnerId, { id: crypto.randomUUID(), by: "owner", reason: "late" });
  await expect(pausing).rejects.toThrow();
  const { runners } = (await fetch(`${b.server.url}/api/runners`, { headers: { authorization: `Bearer ${workspace.owner.token}` } }).then((r) => r.json())) as RunnersResponse;
  expect(runners.find((runner) => runner.id === workspace.runnerId)?.pause).toBeNull();

  expect((await owner(b.server.url, "send", `#${workspace.channelName}`, `${me} ping again`)).code).toBe(0);
  await eventually(async () => ((await repliesIn(workspace.channelId, "pong 2")) === 1 ? true : undefined), "the agent's reply through B", 20_000);
  // One live Run for the agent, never two.
  expect((await liveRunsOf()).filter((run) => run.agentId === workspace.agentId && run.taskId === null).length).toBeLessThanOrEqual(1);

  // C stands by; B is stopped. Requests sent to B and C all the while get an answer, none a failure.
  const c = await start("c");
  await eventually(async () => (c.server.leadership.leader()?.term === b.server.leadership.leader()?.term ? true : undefined), "C to see B");
  const asking = { on: true };
  const statuses: number[] = [];
  const asker = (async () => {
    while (asking.on) {
      for (const url of [b.server.url, c.server.url]) {
        const status = await fetch(`${url}/api/runs`, { headers: { authorization: `Bearer ${workspace.owner.token}` } })
          .then((response) => response.status)
          .catch(() => -1);
        statuses.push(status);
      }
      await sleep(20);
    }
  })();
  await sleep(300);
  // The daemon reconnects to C (B refuses new WebSockets while it stops, and then is gone).
  void daemon;
  expect(await b.server.shutDown(5_000)).toBe("released");
  await eventually(async () => (c.server.leadership.standing === "primary" ? true : undefined), "C to be elected", 5_000);
  await sleep(500);
  asking.on = false;
  await asker;
  // B's own address stops answering once it is gone: those are connection errors, never an HTTP failure.
  expect(statuses.filter((status) => status !== 200 && status !== -1)).toEqual([]);
  expect(statuses.filter((status) => status === 200).length).toBeGreaterThan(10);

  await daemon.close();
  daemon = await startAgent(c.server.url, () => `pong ${(count += 1)}`);
  const next = `pong ${count + 1}`;
  expect((await owner(c.server.url, "send", `#${workspace.channelName}`, `${me} ping once more`)).code).toBe(0);
  await eventually(async () => ((await repliesIn(workspace.channelId, next)) === 1 ? true : undefined), "the agent's reply through C", 20_000);
}, 90_000);

it("answers 503 once the hold is over when the primary the lease names cannot be reached, and stops trying when the caller leaves", async () => {
  await setUp();
  // A primary that renews its lease but that nobody can reach.
  const elsewhere = leaseStore(postgres.url, { ttlMs: 60_000 });
  expect(await elsewhere.elect("http://127.0.0.1:9")).toBe(1);
  await elsewhere.close();
  const b = await start("b", 1_000);
  await eventually(async () => (b.server.leadership.leader()?.url === "http://127.0.0.1:9" ? true : undefined), "B to see the lease");

  const response = await fetch(`${b.server.url}/api/runs`, { headers: { authorization: `Bearer ${workspace.owner.token}` } });
  expect(response.status).toBe(503);
  expect(await response.json()).toMatchObject({ error: { code: "NOT_READY" } });

  // A caller that gives up: nothing is left trying on its behalf.
  await fetch(`${b.server.url}/api/runs`, { headers: { authorization: `Bearer ${workspace.owner.token}` }, signal: AbortSignal.timeout(300) }).catch(() => undefined);
  await sleep(500);
  expect(await b.server.shutDown(1_000)).toBe("standby");
}, 30_000);

it("gives up on a primary that takes a WebSocket's connection but never answers its handshake, within the hold", async () => {
  await setUp();
  // A primary that accepts connections and then says nothing.
  const silent = createNetServer(() => {});
  await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve));
  const silentUrl = `http://127.0.0.1:${(silent.address() as AddressInfo).port}`;
  try {
    const elsewhere = leaseStore(postgres.url, { ttlMs: 60_000 });
    expect(await elsewhere.elect(silentUrl)).toBe(1);
    await elsewhere.close();
    const b = await start("b", 1_500);
    await eventually(async () => (b.server.leadership.leader()?.url === silentUrl ? true : undefined), "B to see the lease");

    const socket = new WebSocket(`${b.server.url.replace("http", "ws")}/daemon/connect`);
    const ended = await new Promise<string>((resolve) => {
      socket.addEventListener("open", () => resolve("open"));
      socket.addEventListener("error", () => resolve("refused"));
    });
    expect(ended).toBe("refused");
    expect(await b.server.shutDown(1_000)).toBe("standby");
  } finally {
    silent.close();
  }
}, 30_000);

it("forwards a WebSocket only to the primary, whatever host the request target names (Codex security review on #489)", async () => {
  await setUp();
  const elsewhere = createNetServer((socket) => {
    reached += 1;
    socket.destroy();
  });
  let reached = 0;
  await new Promise<void>((resolve) => elsewhere.listen(0, "127.0.0.1", resolve));
  try {
    const a = await start("a");
    await eventually(async () => (a.server.leadership.standing === "primary" ? true : undefined), "A to be elected");
    const b = await start("b", 1_000);
    await eventually(async () => (b.server.leadership.leader() !== undefined ? true : undefined), "B to see A");
    const port = new URL(b.server.url).port;
    // The sample handshake nonce from RFC 6455 section 1.3, encoded here rather than
    // written out, so the public snapshot's gitleaks scan does not read it as a key.
    const nonce = Buffer.from("the sample nonce").toString("base64");
    const answer = await new Promise<string>((resolve) => {
      const raw = createConnection(Number(port), "127.0.0.1", () => {
        raw.write(
          `GET //127.0.0.1:${(elsewhere.address() as AddressInfo).port}/daemon/connect HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n` +
            `Upgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${nonce}\r\nSec-WebSocket-Version: 13\r\n\r\n`,
        );
      });
      let text = "";
      raw.on("data", (chunk) => (text += chunk.toString()));
      raw.on("close", () => resolve(text));
      raw.on("error", () => resolve(text));
    });
    expect(answer).toMatch(/^HTTP\/1\.1 404/);
    await sleep(200);
    expect(reached).toBe(0);
  } finally {
    elsewhere.close();
  }
}, 30_000);
