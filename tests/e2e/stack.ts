/**
 * A whole Pier on one machine, for end-to-end tests and the smoke check: a
 * real Postgres database, the server on a socket, a daemon connected to it over
 * a real WebSocket, and agents whose runtime is a script. Everything between a
 * person's message and an agent's reply is the real thing; only the model is not.
 */

import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { startDaemon, type Daemon, type DaemonOptions } from "../../packages/daemon/src/daemon.ts";
import { endRunsInThisProcess } from "../../packages/daemon/src/runs/host/launchRunProcess.ts";
import { endRunProcesses } from "../../packages/daemon/src/runs/host/endRunProcesses.ts";
import type { RuntimeKind } from "../../packages/daemon/src/runtime/runtimeSession.ts";
import { scriptedDriver, type ScriptedTurn } from "../../packages/daemon/src/runtime/testing.ts";
import type { Database } from "../../packages/server/src/db/client.ts";
import {
  createRealPgDatabase,
  seedWorkspace,
  setAgentRuntime,
  type RealPgDatabase,
  type Workspace,
} from "../../packages/server/src/db/testing.ts";
import type { OrchestratorConfig } from "../../packages/server/src/runs/orchestrator.ts";
import type { RuntimeRelease } from "../../packages/server/src/release.ts";
import { startServer, type PierServer } from "../../packages/server/src/server.ts";
import { WEB_SOCKET_PATH, type RuntimeCatalogDto, type WebServerFrame } from "../../packages/shared/src/protocol/index.ts";

const repositoryRoot = fileURLToPath(new URL("../..", import.meta.url));
export const cliEntry = join(repositoryRoot, "packages/cli/dist/pier.js");

export interface Finished {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

export function runCommand(command: string, args: readonly string[], env: NodeJS.ProcessEnv): Promise<Finished> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code: code ?? -1, stdout, stderr }));
  });
}

/** What a scripted agent can do in a turn: read its input and run `pier`, as a real agent's shell tool would. */
export interface AgentTurn {
  readonly turn: ScriptedTurn;
  /** The agent's own handle, as its system prompt states it. */
  readonly handle: string;
  /** The conversation the input's messages came from, as the agent addresses it. */
  readonly conversation: string | undefined;
  /** Runs `pier` with the Run's environment: through its wrapper and the daemon's proxy. */
  pier(...args: string[]): Promise<Finished>;
  /** Sends a message; when it is held back for unseen messages, reads them and sends the draft. */
  say(target: string, text: string): Promise<Finished>;
}

export type AgentScript = (agent: AgentTurn) => void | Promise<void>;

function agentTurn(turn: ScriptedTurn): AgentTurn {
  const environment: NodeJS.ProcessEnv = { ...process.env };
  for (const [name, value] of Object.entries(turn.options.env ?? {})) {
    if (value === null) delete environment[name];
    else environment[name] = value;
  }
  const pier = (...args: string[]): Promise<Finished> => runCommand("pier", args, environment);
  return {
    turn,
    handle: /Your handle in Pier is @(\S+)\./.exec(turn.options.appendSystemPrompt ?? "")?.[1] ?? "",
    conversation: /<pier-messages conversation="([^"]+)"/.exec(turn.input)?.[1],
    pier,
    async say(target, text) {
      const sent = await pier("send", target, text);
      if (sent.code !== 3) return sent;
      await pier("read", target, "--unread");
      return pier("send", target, "--send-draft");
    },
  };
}

export interface StackOptions {
  /**
   * A script that plays the agent, or the real runtime to run it with: this machine's own binary and login. Or a
   * module whose runtime the Runs load, with the daemon in a process of its own, which `killDaemon` kills (T-1138).
   */
  readonly agent:
    | AgentScript
    | { readonly runtime: RuntimeKind; readonly model?: string | undefined }
    | { readonly module: string; readonly env?: Readonly<Record<string, string>> };
  readonly orchestrator?: Partial<OrchestratorConfig>;
  readonly daemon?: Partial<Pick<DaemonOptions, "runHeartbeatMs" | "killGraceMs" | "idleLimitMs" | "memoryTidyRestMs" | "memoryTidyIntervalMs" | "readPrs" | "buildSha" | "execs">>;
  /** What a scripted agent's runtime says it offers. Absent: it cannot say. */
  readonly catalog?: RuntimeCatalogDto;
  /** What the server says it runs, and its changelog. Absent: none, as from a checkout. */
  readonly release?: RuntimeRelease;
  /** The built web page to serve next to the API (`packages/web/dist`). */
  readonly webRoot?: string;
}

export interface Stack {
  readonly database: Database;
  /** The throwaway database the stack created, dropped again by `close`. */
  readonly databaseUrl: string;
  readonly workspace: Workspace;
  readonly channel: string;
  /** The daemon's own directory. */
  readonly pierHome: string;
  server: PierServer;
  daemon: Daemon;
  /** `pier ...` as the owner runs it in their own terminal. */
  asOwner(...args: string[]): Promise<Finished>;
  /**
   * A signed-in page's event socket. Resolves once the server said `ready`, with everything it says
   * after that, heartbeats left out. Closed with the stack.
   */
  listen(token: string): Promise<WebServerFrame[]>;
  /** Stops the server, runs `whileDown`, and starts a new server on the same port: with another release, a deployment. */
  restartServer(whileDown: () => Promise<void>, release?: RuntimeRelease): Promise<void>;
  /** Shuts the daemon down, leaving its Runs to the next, and starts a new one in the same home. */
  restartDaemon(): Promise<void>;
  /** With the agent's runtime in a module: kills the daemon's process outright, as SIGKILL does, and its Runs go on. */
  killDaemon(): Promise<void>;
  /** With the agent's runtime in a module: starts a daemon in the same home, after `killDaemon`. */
  startDaemon(): Promise<void>;
  close(): Promise<void>;
}

/** Fast enough for tests; the proportions between the settings are those of the defaults. */
const QUICK: Partial<OrchestratorConfig> = { reconcileIntervalMs: 200, backoffBaseMs: 200, backoffMaxMs: 2_000 };

export async function startStack(options: StackOptions): Promise<Stack> {
  const postgres: RealPgDatabase = await createRealPgDatabase();
  const database = postgres.connect();
  const workspace = await database.db.transaction(seedWorkspace);
  const { agent, catalog } = options;
  if (typeof agent !== "function" && "runtime" in agent) await setAgentRuntime(database.db, workspace.agentId, agent.runtime, agent.model);
  const home = await mkdtemp(join(tmpdir(), "pier-stack-"));

  const serve = (port: number, release = options.release): Promise<PierServer> =>
    startServer({
      release,
      db: database.db,
      port,
      hostname: "127.0.0.1",
      orchestrator: { ...QUICK, ...options.orchestrator },
      webRoot: options.webRoot,
      memoryRoot: join(home, "server", "memory"),
      attachmentsRoot: join(home, "server", "attachments"),
    });
  let server = await serve(0);
  const port = Number(new URL(server.url).port);

  let child: ReturnType<typeof spawn> | undefined;
  const launchDaemon = (): Promise<Daemon> =>
    typeof agent !== "function" && "module" in agent
      ? launchDaemonProcess(agent.module, agent.env ?? {})
      : startDaemon({
      serverUrl: `http://127.0.0.1:${port}`,
      runnerToken: workspace.runnerToken,
      pierHome: join(home, "pier"),
      cliEntry,
      version: "test",
      // A script gets test timings; a real runtime gets the daemon's own.
      ...(typeof agent === "function"
        ? {
            loadDriver: async () => ({ ...scriptedDriver((turn) => agent(agentTurn(turn))), ...(catalog === undefined ? {} : { listModels: async () => catalog }) }),
            runHeartbeatMs: 100,
            killGraceMs: 300,
          }
        : {}),
      link: { reconnectBaseMs: 50, reconnectMaxMs: 200 },
      ...options.daemon,
    });
  /** `daemonProcess.ts`, as `pier daemon run` runs the daemon: ready once it printed so. */
  const launchDaemonProcess = (driverModule: string, env: Readonly<Record<string, string>>): Promise<Daemon> =>
    new Promise((resolve, reject) => {
      const daemonOptions = {
        serverUrl: `http://127.0.0.1:${port}`,
        runnerToken: workspace.runnerToken,
        pierHome: join(home, "pier"),
        cliEntry,
        version: "test",
        runHeartbeatMs: 100,
        killGraceMs: 300,
        link: { reconnectBaseMs: 50, reconnectMaxMs: 200 },
        ...options.daemon,
        driverModule,
      };
      const started = spawn(process.execPath, [fileURLToPath(new URL("./daemonProcess.ts", import.meta.url)), JSON.stringify(daemonOptions)], {
        env: { ...process.env, ...env },
        // Its stdin ends with this process, so that a test killed before its `close` leaves no daemon behind.
        stdio: ["pipe", "pipe", "inherit"],
      });
      child = started;
      started.on("error", reject);
      started.on("exit", (code) => reject(new Error(`The daemon's process exited with ${code} before it was ready`)));
      let said = "";
      started.stdout?.on("data", (chunk: Buffer) => {
        said += chunk.toString("utf8");
        const ready = /^ready (.*)$/m.exec(said);
        if (ready === null) return;
        const recoveredRunIds = JSON.parse(ready[1] ?? "[]") as string[];
        resolve({
          recoveredRunIds,
          connected: true,
          pause: undefined,
          quiet: () => false,
          close: () => stopChild(started, "SIGTERM"),
        });
      });
    });

  const ownerEnv = { PATH: process.env.PATH, HOME: home, PIER_TOKEN: workspace.owner.token, PIER_URL: server.url };
  const pages: WebSocket[] = [];
  const stack: Stack = {
    database,
    databaseUrl: postgres.url,
    workspace,
    channel: `#${workspace.channelName}`,
    pierHome: join(home, "pier"),
    server,
    daemon: await launchDaemon(),
    asOwner: (...args) => runCommand(process.execPath, [cliEntry, ...args], ownerEnv),
    async listen(token) {
      const socket = new WebSocket(server.url.replace(/^http/, "ws") + WEB_SOCKET_PATH);
      pages.push(socket);
      const heard: WebServerFrame[] = [];
      await new Promise<void>((resolve, reject) => {
        socket.addEventListener("open", () => socket.send(JSON.stringify({ type: "auth", token })));
        socket.addEventListener("close", (event) => reject(new Error(`The server closed the socket with ${event.code}`)));
        socket.addEventListener("message", (event) => {
          const frame = JSON.parse(String(event.data)) as WebServerFrame;
          if (frame.type === "ping") socket.send(JSON.stringify({ type: "pong" }));
          else if (frame.type === "ready") resolve();
          else heard.push(frame);
        });
      });
      return heard;
    },
    async restartServer(whileDown, release) {
      await server.close();
      await whileDown();
      server = await serve(port, release ?? options.release);
      stack.server = server;
    },
    async restartDaemon() {
      await stack.daemon.close();
      stack.daemon = await launchDaemon();
    },
    async killDaemon() {
      if (child === undefined) throw new Error("The daemon runs in this process: there is nothing to kill.");
      await stopChild(child, "SIGKILL");
    },
    async startDaemon() {
      stack.daemon = await launchDaemon();
    },
    async close() {
      for (const page of pages.splice(0)) page.close();
      await stack.daemon.close();
      // A daemon leaves its Runs running for the next one (T-1138): here there is none.
      await endRunsInThisProcess();
      await endRunProcesses(join(home, "pier"));
      await server.close();
      await postgres.drop();
      await rm(home, { recursive: true, force: true });
    },
  };
  return stack;
}

/** Stops a child process with `signal`, and settles once it has gone. */
function stopChild(child: ReturnType<typeof spawn>, signal: NodeJS.Signals): Promise<void> {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve();
    child.once("exit", () => resolve());
    child.kill(signal);
  });
}

/** Resolves with the first value `look` returns that is not undefined, or fails after `timeoutMs`. */
export async function eventually<T>(look: () => Promise<T | undefined>, what: string, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const found = await look();
    if (found !== undefined) return found;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await sleep(25);
  }
}
