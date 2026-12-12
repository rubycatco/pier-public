// The `pier-server` process: `serve` (the default), `migrate` and `bootstrap`.
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { attachmentStoreFromEnv, StorageConfigError } from "./attachments/store.ts";
import { setPassword } from "./auth/passwords.ts";
import { addToChannel, createAgent, createChannel, createRunner, moveAgent, serverCommand } from "./admin.ts";
import { AlreadyBootstrappedError, bootstrapWorkspace } from "./bootstrap.ts";
import { connectDatabase, type DbTx } from "./db/client.ts";
import { migrateDatabase } from "./db/migrations.ts";
import { InvalidRequestError } from "./errors.ts";
import type { OrchestratorConfig } from "./runs/orchestrator.ts";
import { DEFAULT_FRESH_SESSION_POLICY } from "./runs/runLifecycle.ts";
import { loadRunnerPackage } from "./http/runnerPackage.ts";
import { startServer } from "./server.ts";

const USAGE = `Usage: pier-server <command>

  serve        Run the server (default): the HTTP API, the web page, and the daemon connections that run agents.
               PORT (default 3000), HOST (default 127.0.0.1)
               PIER_ALLOWED_HOSTS: host names the web page is served under besides localhost and 127.0.0.1,
               comma-separated, such as pier.example.com behind a proxy. Sign-in is refused under any other.
               PIER_WEB_DIST (default packages/web/dist): the built web page; build it with pnpm --filter @pier/web build
               PIER_DATA_DIR (default ~/.pier/server): what the server keeps on disk: each agent's memory, as a git repository, and attachments.
               BUCKET_NAME: keep attachments in this S3 bucket instead, such as one fly storage create made; it then also needs
               AWS_ENDPOINT_URL_S3, AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY, and AWS_REGION (default auto).
               Files already in PIER_DATA_DIR/attachments are copied with node packages/server/src/attachments/copyToBucket.ts.
               PIER_SLOW_OPERATION_MS (default 200): log HTTP requests and background ticks taking longer than this many milliseconds.
               PIER_RUN_LEASE_SECONDS (default 600): a Run whose daemon reports nothing for this long is ended.
               PIER_WAKE_DEPTH_LIMIT (default 4): how many hops agents may wake each other, and themselves with
               pier wake, before a person has to speak. Changes to Tasks wake up to four times as many.
               PIER_WAKE_MAX_DELAY_HOURS (default 24): the furthest ahead an agent may set a wake with pier wake.
               PIER_WAKE_MAX_PENDING (default 5): how many wakes one agent may have still to come.
               PIER_FRESH_SESSION_AFTER_MINUTES (default 60) and PIER_FRESH_SESSION_MIN_CONTEXT_TOKENS (default 128000):
               an agent's session unused this long whose context holds at least this many tokens is not resumed,
               since its prompt cache has expired; a new session starts instead. A very large floor turns this off.
  migrate      Apply pending database migrations.
  bootstrap    Migrate, then set up an empty database: owner, local runner, first agent, #general.
               --owner <handle>  (default "owner")
               --agent <handle>  (default "agent")
               --runtime <name>  (default "claude")
  password <handle>
               Set a person's password for the web page; it signs them out everywhere.
               Asks for it twice at a terminal, otherwise reads it from standard input.
  agent create <handle>
               Add an agent, working on the only runner, in #general.
               --runtime <name>  claude (default), codex, antigravity, pi, kimi or dsh
               --model <name>    the runtime's own name of a model (default: the runtime's default)
               --effort <name>   the runtime's own name of a reasoning effort, such as high (default: the runtime's default)
               --runner <name>   when there is more than one
               --channel <name>  a channel to put it in instead of #general; repeat for more
  agent move <handle> --runner <name>
               Have an agent work on another runner from its next Run on; refused while it is at work.
               Its sessions start anew there; its messages, Tasks and memory stay with it.
  runner create <name>
               Add a runner for another machine and print its token, once, for that machine's daemon.
  channel create <name> [@handle...]
               Add a channel with the owner, as its admin, and the people and agents named.
               --private         seen only by its members
  channel add <channel> <@handle...>
               Put people and agents in a channel.

Every command reads DATABASE_URL.`;

/** How long in-flight requests get to finish after SIGTERM before the process exits anyway. */
const SHUTDOWN_GRACE_MS = 25_000;

function databaseUrl(): string {
  const url = process.env.DATABASE_URL;
  if (url === undefined || url === "") {
    console.error("DATABASE_URL is not set.");
    process.exit(1);
  }
  return url;
}

/** A positive whole number from the environment, or undefined when the variable is unset. */
function positiveInteger(name: string): number | undefined {
  const text = process.env[name];
  if (text === undefined || text === "") return undefined;
  if (!/^[1-9]\d{0,8}$/.test(text)) {
    console.error(`${name} must be a positive whole number, not "${text}".`);
    process.exit(1);
  }
  return Number(text);
}

async function runServer(): Promise<void> {
  const leaseSeconds = positiveInteger("PIER_RUN_LEASE_SECONDS");
  const wakeDepthLimit = positiveInteger("PIER_WAKE_DEPTH_LIMIT");
  const maxWakeDelayHours = positiveInteger("PIER_WAKE_MAX_DELAY_HOURS");
  const maxPendingWakes = positiveInteger("PIER_WAKE_MAX_PENDING");
  const freshAfterMinutes = positiveInteger("PIER_FRESH_SESSION_AFTER_MINUTES");
  const freshMinContextTokens = positiveInteger("PIER_FRESH_SESSION_MIN_CONTEXT_TOKENS");
  const orchestrator: Partial<OrchestratorConfig> = {
    ...(leaseSeconds === undefined ? {} : { leaseMs: leaseSeconds * 1_000 }),
    ...(wakeDepthLimit === undefined ? {} : { wakeDepthLimit }),
    freshSession: {
      afterMs: (freshAfterMinutes ?? DEFAULT_FRESH_SESSION_POLICY.afterMs / 60_000) * 60_000,
      minContextTokens: freshMinContextTokens ?? DEFAULT_FRESH_SESSION_POLICY.minContextTokens,
    },
  };

  const webRoot = process.env.PIER_WEB_DIST ?? fileURLToPath(new URL("../../web/dist", import.meta.url));
  const webBuilt = existsSync(join(webRoot, "index.html"));

  const dataDir = process.env.PIER_DATA_DIR ?? join(homedir(), ".pier", "server");
  let attachmentStore;
  try {
    attachmentStore = attachmentStoreFromEnv(process.env, join(dataDir, "attachments"));
  } catch (error) {
    if (!(error instanceof StorageConfigError)) throw error;
    console.error(error.message);
    process.exit(1);
  }
  const database = connectDatabase(databaseUrl());
  const server = await startServer({
    db: database.db,
    port: Number(process.env.PORT ?? 3000),
    // Loopback unless told otherwise: Phase 1 runs on its owner's machine.
    hostname: process.env.HOST ?? "127.0.0.1",
    orchestrator,
    wakes: {
      ...(maxWakeDelayHours === undefined ? {} : { maxDelayMs: maxWakeDelayHours * 60 * 60_000 }),
      ...(maxPendingWakes === undefined ? {} : { maxPending: maxPendingWakes }),
    },
    webRoot: webBuilt ? webRoot : undefined,
    memoryRoot: join(dataDir, "memory"),
    attachmentStore,
    runnerPackage: process.env.PIER_RUNNER_PACKAGE_DIR ? await loadRunnerPackage(process.env.PIER_RUNNER_PACKAGE_DIR) : undefined,
  });
  console.log(`Pier server listening on ${server.url}`);
  if (!webBuilt) {
    console.log(`No web page at ${webRoot}: serving the API only. Build the page with: pnpm --filter @pier/web build`);
  }

  let stopping = false;
  const shutDown = (signal: string): void => {
    if (stopping) return;
    stopping = true;
    console.log(`${signal} received: finishing in-flight requests.`);
    setTimeout(() => process.exit(1), SHUTDOWN_GRACE_MS).unref();
    void server
      .close()
      .then(() => database.close())
      .then(() => process.exit(0));
  };
  process.on("SIGTERM", () => shutDown("SIGTERM"));
  process.on("SIGINT", () => shutDown("SIGINT"));
}

async function runBootstrap(args: string[]): Promise<void> {
  const { values } = parseArgs({
    args,
    options: {
      owner: { type: "string", default: "owner" },
      agent: { type: "string", default: "agent" },
      runtime: { type: "string", default: "claude" },
    },
  });

  const url = databaseUrl();
  await migrateDatabase(url);
  const database = connectDatabase(url, { maxConnections: 1 });
  try {
    const result = await database.db.transaction((tx) =>
      bootstrapWorkspace(tx, { ownerHandle: values.owner, agentHandle: values.agent, agentRuntime: values.runtime }),
    );
    console.log(`Pier is set up.

  Owner    @${result.owner.handle}
  Agent    @${result.agent.handle} (${result.agent.runtime})
  Runner   ${result.runner.name}
  Channel  #${result.channel.name}

These tokens are shown once and are not stored. Keep them somewhere safe.

  Owner API token   ${result.owner.token}
  Runner token      ${result.runner.token}`);
  } catch (error) {
    if (error instanceof AlreadyBootstrappedError || error instanceof InvalidRequestError) {
      console.error(error.message);
      process.exitCode = 1;
      return;
    }
    throw error;
  } finally {
    await database.close();
  }
}

/** A line typed at the terminal without showing it. */
function askHidden(question: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const input = process.stdin;
    process.stdout.write(question);
    input.setRawMode(true);
    input.resume();
    let typed = "";
    const onData = (chunk: Buffer): void => {
      for (const character of chunk.toString("utf8")) {
        if (character === "\r" || character === "\n") {
          input.off("data", onData);
          input.setRawMode(false);
          input.pause();
          process.stdout.write("\n");
          return resolve(typed);
        }
        if (character === "\u0003") {
          input.setRawMode(false);
          process.stdout.write("\n");
          return reject(new Error("Canceled."));
        }
        typed = character === "\u007f" ? [...typed].slice(0, -1).join("") : typed + character;
      }
    };
    input.on("data", onData);
  });
}

async function runPassword(args: string[]): Promise<void> {
  const [handle] = args;
  if (handle === undefined) {
    console.error("Usage: pier-server password <handle>");
    process.exitCode = 2;
    return;
  }
  let password: string;
  if (process.stdin.isTTY) {
    password = await askHidden(`New password for @${handle.replace(/^@/, "")}: `);
    if ((await askHidden("Again: ")) !== password) {
      console.error("The two did not match. Nothing changed.");
      process.exitCode = 1;
      return;
    }
  } else {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
    password = Buffer.concat(chunks).toString("utf8").replace(/\r?\n$/, "");
  }
  const database = connectDatabase(databaseUrl(), { maxConnections: 1 });
  try {
    await database.db.transaction((tx) => setPassword(tx, handle, password));
    console.log(`@${handle.replace(/^@/, "")} can sign in to the web page with that password now.`);
  } catch (error) {
    if (!(error instanceof InvalidRequestError)) throw error;
    console.error(error.message);
    process.exitCode = 1;
  } finally {
    await database.close();
  }
}

/** Runs one change in a transaction and prints what it did; a refused request prints why and exits 1. */
async function change<T>(work: (tx: DbTx) => Promise<T>, report: (result: T) => string): Promise<void> {
  const database = connectDatabase(databaseUrl(), { maxConnections: 1 });
  try {
    console.log(report(await database.db.transaction(work)));
  } catch (error) {
    if (!(error instanceof InvalidRequestError)) throw error;
    console.error(error.message);
    process.exitCode = 1;
  } finally {
    await database.close();
  }
}

async function runAgent(args: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      runtime: { type: "string", default: "claude" },
      model: { type: "string" },
      effort: { type: "string" },
      runner: { type: "string" },
      channel: { type: "string", multiple: true },
    },
  });
  const [action, handle, ...extra] = positionals;
  if (action === "move" && handle !== undefined && extra.length === 0 && values.runner !== undefined) {
    const runner = values.runner;
    return change(
      (tx) => moveAgent(tx, serverCommand, { handle, runner }),
      (moved) =>
        `Moved @${moved.handle} from runner ${moved.from ?? "(none)"} to ${moved.to}; its next Run starts there.` +
        (moved.ended.length === 0
          ? ""
          : ` Ended ${moved.ended.length} idle Run(s) on ${moved.from ?? "the old runner"}; its daemon stops them when it next reports.`),
    );
  }
  if (action !== "create" || handle === undefined || extra.length > 0) {
    console.error(USAGE);
    process.exitCode = 2;
    return;
  }
  await change(
    (tx) => createAgent(tx, serverCommand, {
        handle,
        runtime: values.runtime,
        model: values.model,
        effort: values.effort,
        runner: values.runner,
        channels: values.channel,
      }),
    (agent) =>
      `Added @${agent.handle}: ${agent.runtime}${agent.model === undefined ? "" : ` (${agent.model})`}` +
      `${agent.effort === undefined ? "" : `, effort ${agent.effort}`} on runner ${agent.runner}` +
      (agent.channels.length === 0 ? ", in no channel yet." : `, in ${agent.channels.map((name) => `#${name}`).join(", ")}.`),
  );
}

async function runRunner(args: string[]): Promise<void> {
  const [action, name, ...extra] = parseArgs({ args, allowPositionals: true }).positionals;
  if (action !== "create" || name === undefined || extra.length > 0) {
    console.error(USAGE);
    process.exitCode = 2;
    return;
  }
  await change(
    (tx) => createRunner(tx, serverCommand, { name }),
    (runner) => `Added runner ${runner.name}. Its token, shown only now; start that machine's daemon with it:

  PIER_RUNNER_TOKEN=${runner.token}`,
  );
}

async function runChannel(args: string[]): Promise<void> {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { private: { type: "boolean", default: false } } });
  const [action, name, ...handles] = positionals;
  if (action === "create" && name !== undefined) {
    return change(
      (tx) => createChannel(tx, serverCommand, { name, private: values.private, members: handles }),
      (channel) => `Added ${channel.private ? "private " : ""}#${channel.name} with ${channel.members.map((h) => `@${h}`).join(", ")}.`,
    );
  }
  if (action === "add" && name !== undefined && handles.length > 0 && !values.private) {
    return change(
      (tx) => addToChannel(tx, serverCommand, { channel: name, handles }),
      ({ channel, added, alreadyIn }) =>
        [
          added.length > 0 ? `Added ${added.map((h) => `@${h}`).join(", ")} to #${channel}.` : "",
          alreadyIn.length > 0 ? `Already in #${channel}: ${alreadyIn.map((h) => `@${h}`).join(", ")}.` : "",
        ]
          .filter((line) => line !== "")
          .join("\n"),
    );
  }
  console.error(USAGE);
  process.exitCode = 2;
}

const [command = "serve", ...args] = process.argv.slice(2);
switch (command) {
  case "serve":
    await runServer();
    break;
  case "migrate":
    await migrateDatabase(databaseUrl());
    console.log("Migrations applied.");
    break;
  case "bootstrap":
    await runBootstrap(args);
    break;
  case "password":
    await runPassword(args);
    break;
  case "agent":
    await runAgent(args);
    break;
  case "runner":
    await runRunner(args);
    break;
  case "channel":
    await runChannel(args);
    break;
  default:
    console.error(USAGE);
    process.exitCode = 2;
}
