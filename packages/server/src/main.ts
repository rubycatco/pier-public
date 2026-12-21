// The `pier-server` process: `serve` (the default), `migrate` and `bootstrap`.
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { attachmentStoreFromEnv, StorageConfigError } from "./attachments/store.ts";
import { githubWebhookSecretFromEnv } from "./github/webhook.ts";
import { emailSenderFromEnv } from "./email/sender.ts";
import { createMcpConnections, mcpConnectionsFromEnv } from "./mcp/connections.ts";
import { setPassword } from "./auth/passwords.ts";
import { storage } from "./memory/storage.ts";
import { turnOffTwoFactorByHandle } from "./auth/twoFactor.ts";
import { addToChannel, createAgent, createChannel, createRunner, moveAgent, serverCommand } from "./admin.ts";
import { AlreadyBootstrappedError, bootstrapOwner, bootstrapWorkspace } from "./bootstrap.ts";
import { connectDatabase, type DbTx } from "./db/client.ts";
import type { WakeLimits } from "./wakes/wakes.ts";
import { migrateDatabase } from "./db/migrations.ts";
import { InvalidRequestError } from "./errors.ts";
import type { OrchestratorConfig } from "./runs/orchestrator.ts";
import { DEFAULT_FRESH_SESSION_POLICY } from "./runs/runLifecycle.ts";
import { loadRunnerPackage } from "./http/runnerPackage.ts";
import { startServer } from "./server.ts";
import { fencedDatabase, startHaServer } from "./ha/haServer.ts";
import { leaseStore } from "./ha/lease.ts";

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
               PIER_MCP_SENTRY_ORG, PIER_MCP_SENTRY_PROJECT and PIER_MCP_SENTRY_TOKEN, all three or none: the Sentry project
               agents may read through the server once the owner approves it, and the API token the server calls Sentry with.
               The token stays on the server; give it only the scopes that read that one project.
               PIER_GITHUB_WEBHOOK_SECRET: the webhook secret of a GitHub App whose webhook URL is <this server>/api/github/webhook.
               A signed delivery about a pull request makes the server ask the daemons how the Tasks' pull requests stand
               within seconds instead of at the next 2-minute round. Without it, the secret made on the Manage page is used;
               without either the server takes no deliveries.
               PIER_EMAIL_RESEND_API_KEY and PIER_EMAIL_FROM, both or neither: send email through Resend (resend.com), from an
               address on a domain verified there, such as "Pier <pier@example.com>". People can then add an email address in
               Settings and reset a forgotten password by it. Links in emails use https:// with the name the page was opened under.
               PIER_ASYNC_MESSAGE_COMMIT=1: sending, reading and marking read do not wait for the database to flush each commit
               to disk, for a database whose disk stalls. A database crash can then lose messages the server already accepted:
               docs/self-hosting.md, "A database whose disk stalls", before you set it.
               PIER_SLOW_OPERATION_MS (default 200): log HTTP requests and background ticks taking longer than this many milliseconds;
               a request_counts line each minute counts all of them, and the slow ones, per route.
               PIER_INTERNAL_URL: run as one of several server processes on one database, reached by the others at this
               address, such as http://[fdaa:0:1::3]:3000. One is the primary; the others forward to it and take over when it
               stops. Needs PIER_SHARED_KEY's shared storage and BUCKET_NAME. docs/self-hosting.md, "Several server processes".
               PIER_RUN_LEASE_SECONDS (default 600): a Run whose daemon reports nothing for this long is ended.
               PIER_WAKE_DEPTH_LIMIT (default 4): how many hops agents may wake each other by what they say before
               a person has to speak. Changes to Tasks, and an agent's own pier wake, go up to four times as many.
               PIER_WAKE_MAX_DELAY_HOURS (default 24, and 2160 in an open Task's workroom): the furthest ahead an agent
               may set a wake with pier wake. Set, it is the furthest everywhere, open Tasks included.
               PIER_WAKE_MAX_PENDING (default 5): how many wakes one agent may have still to come outside open Tasks,
               and as many in each open Task's workroom.
               PIER_FRESH_SESSION_AFTER_MINUTES (default 60) and PIER_FRESH_SESSION_MIN_CONTEXT_TOKENS (default 128000):
               an agent's session unused this long whose context holds at least this many tokens is not resumed,
               since its prompt cache has expired; a new session starts instead. A very large floor turns this off.
  migrate      Apply pending database migrations.
  bootstrap    Migrate, then set up an empty database: owner, local runner, first agent, #general.
               --owner <handle>  (default "owner")
               --agent <handle>  (default "agent")
               --runtime <name>  (default "claude")
               --no-agent        only the owner and #general, with no runner: add computers, and agents
                                 on them, in the web page (Computers and Manage)
  password <handle>
               Set a person's password for the web page; it signs them out everywhere.
               Asks for it twice at a terminal, otherwise reads it from standard input. Two-factor sign-in stays as it was.
  two-factor off <handle>
               Turn off a person's two-factor sign-in, for when they lost both their authenticator app and
               their recovery codes. They sign in with their password alone and can turn it on again in Settings.
  agent create <handle>
               Add an agent, working on the only runner, in #general.
               --runtime <name>  claude (default), codex, antigravity, pi, kimi, dsh or minimax-code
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

/** `PIER_WAKE_MAX_DELAY_HOURS`, when set: the furthest a wake may be set everywhere, open Tasks included. */
const wakeDelay = (hours: number | undefined): Partial<Pick<WakeLimits, "maxDelayMs" | "maxTaskDelayMs">> =>
  hours === undefined ? {} : { maxDelayMs: hours * 60 * 60_000, maxTaskDelayMs: hours * 60 * 60_000 };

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
  let mcp;
  let githubWebhookSecret;
  let emailSender;
  try {
    mcp = createMcpConnections(mcpConnectionsFromEnv(process.env));
    githubWebhookSecret = githubWebhookSecretFromEnv(process.env);
    emailSender = emailSenderFromEnv(process.env);
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
  const internalUrl = process.env.PIER_INTERNAL_URL?.trim() ?? "";
  if (internalUrl !== "") return runWithOthers(internalUrl, { orchestrator, maxWakeDelayHours, maxPendingWakes, webRoot, webBuilt, dataDir, attachmentStore, mcp, githubWebhookSecret, emailSender });
  const database = connectDatabase(databaseUrl());
  const server = await startServer({
    db: database.db,
    port: Number(process.env.PORT ?? 3000),
    // Loopback unless told otherwise: Phase 1 runs on its owner's machine.
    hostname: process.env.HOST ?? "127.0.0.1",
    orchestrator,
    // Only this server, not tests, compares what needs people with the record of who owes a response (T-1254): log lines.
    comparePeople: true,
    wakes: {
      ...wakeDelay(maxWakeDelayHours),
      ...(maxPendingWakes === undefined ? {} : { maxPending: maxPendingWakes }),
    },
    webRoot: webBuilt ? webRoot : undefined,
    ...await storage(database.db, dataDir, process.env.PIER_SHARED_KEY),
    attachmentStore,
    mcp,
    githubWebhookSecret,
    emailSender,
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

/** How long a process that runs with others has after SIGTERM: Fly gives 30 s, and a forwarded long poll lasts 25. */
const HANDOVER_GRACE_MS = 28_000;

/** One of several processes on one database (`PIER_INTERNAL_URL`, ha/haServer.ts, T-849). */
async function runWithOthers(
  internalUrl: string,
  settings: {
    orchestrator: Partial<OrchestratorConfig>;
    maxWakeDelayHours: number | undefined;
    maxPendingWakes: number | undefined;
    webRoot: string;
    webBuilt: boolean;
    dataDir: string;
    attachmentStore: Awaited<ReturnType<typeof attachmentStoreFromEnv>>;
    mcp: ReturnType<typeof createMcpConnections>;
    githubWebhookSecret: string | undefined;
    emailSender: ReturnType<typeof emailSenderFromEnv>;
  },
): Promise<void> {
  // Plain HTTP on the private network between the processes: that is all forwarding speaks.
  if (!URL.canParse(internalUrl) || new URL(internalUrl).protocol !== "http:") {
    console.error(`PIER_INTERNAL_URL must be an http:// URL the other server processes reach this one at on a private network, such as http://[fdaa::3]:3000, not "${internalUrl}".`);
    process.exit(1);
  }
  const url = databaseUrl();
  const { database, attach } = fencedDatabase(url);
  const stored = await storage(database.db, settings.dataDir, process.env.PIER_SHARED_KEY);
  // Every process must see the same memory and two-factor key: on its own disk, each would have its own (S1, T-848).
  if (typeof stored.memoryRoot === "string") {
    console.error("PIER_INTERNAL_URL needs the shared storage of PIER_SHARED_KEY: docs/self-hosting.md, \"Several server processes\".");
    process.exit(1);
  }
  // So must every attachment: on the primary's own disk, the next primary would answer 404 for it.
  if ((process.env.BUCKET_NAME?.trim() ?? "") === "") {
    console.error("PIER_INTERNAL_URL needs attachments in a bucket that every process reaches: set BUCKET_NAME. docs/self-hosting.md, \"Several server processes\".");
    process.exit(1);
  }
  const lease = leaseStore(url);
  const server = await startHaServer(
    {
      db: database.db,
      port: Number(process.env.PORT ?? 3000),
      hostname: process.env.HOST ?? "127.0.0.1",
      orchestrator: settings.orchestrator,
      comparePeople: true,
      wakes: {
        ...wakeDelay(settings.maxWakeDelayHours),
        ...(settings.maxPendingWakes === undefined ? {} : { maxPending: settings.maxPendingWakes }),
      },
      webRoot: settings.webBuilt ? settings.webRoot : undefined,
      ...stored,
      attachmentStore: settings.attachmentStore,
      mcp: settings.mcp,
      githubWebhookSecret: settings.githubWebhookSecret,
      emailSender: settings.emailSender,
      runnerPackage: process.env.PIER_RUNNER_PACKAGE_DIR ? await loadRunnerPackage(process.env.PIER_RUNNER_PACKAGE_DIR) : undefined,
      internalUrl,
      lease,
    },
    { attach },
  );
  console.log(`Pier server listening on ${server.url}, reached by the others at ${internalUrl}`);
  // The others forward to that address: one this process cannot reach itself at is a mistake to find now.
  try {
    const answer = await fetch(new URL("/healthz", internalUrl), { signal: AbortSignal.timeout(3_000) });
    if (!answer.ok) throw new Error(`HTTP ${answer.status}`);
  } catch (error) {
    console.error(`This server does not answer at PIER_INTERNAL_URL (${internalUrl}): ${error instanceof Error ? error.message : String(error)}. Check HOST and the address.`);
    process.exit(1);
  }

  let stopping = false;
  const shutDown = (signal: string): void => {
    if (stopping) return;
    stopping = true;
    console.log(`${signal} received: handing over.`);
    setTimeout(() => process.exit(1), HANDOVER_GRACE_MS + 1_000).unref();
    void server
      .shutDown(HANDOVER_GRACE_MS)
      .then(async (outcome) => {
        if (outcome === "kept") {
          // Requests still running: the lease is left to run out, and the fence refuses what they would still write.
          console.error("Requests were still running: leaving the lease to run out.");
          process.exit(1);
        }
        await Promise.all([lease.close(), database.close()]);
        process.exit(0);
      });
  };
  process.on("SIGTERM", () => shutDown("SIGTERM"));
  process.on("SIGINT", () => shutDown("SIGINT"));
}

async function runBootstrap(args: string[]): Promise<void> {
  const { values } = parseArgs({
    args,
    options: {
      owner: { type: "string", default: "owner" },
      agent: { type: "string" },
      runtime: { type: "string" },
      "no-agent": { type: "boolean", default: false },
    },
  });
  const noAgent = values["no-agent"];
  if (noAgent && (values.agent !== undefined || values.runtime !== undefined)) {
    console.error("--no-agent sets up no agent: leave out --agent and --runtime, or --no-agent.");
    process.exitCode = 2;
    return;
  }

  const url = databaseUrl();
  await migrateDatabase(url);
  const database = connectDatabase(url, { maxConnections: 1 });
  try {
    if (noAgent) {
      const result = await database.db.transaction((tx) => bootstrapOwner(tx, values.owner));
      console.log(`Pier is set up.

  Owner    @${result.owner.handle}
  Channel  #${result.channel.name}

This token is shown once and is not stored. Only the pier command in your own shell needs it;
the web page signs in with a password.

  Owner API token   ${result.owner.token}

Next: set a password (password ${result.owner.handle}), sign in to the web page, add this computer
under Computers, Add a computer, and then an agent on it under Manage.`);
      return;
    }
    const agentHandle = values.agent ?? "agent";
    const agentRuntime = values.runtime ?? "claude";
    const result = await database.db.transaction((tx) =>
      bootstrapWorkspace(tx, { ownerHandle: values.owner, agentHandle, agentRuntime }),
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

async function runTwoFactor(args: string[]): Promise<void> {
  const [action, handle, ...extra] = args;
  if (action !== "off" || handle === undefined || extra.length > 0) {
    console.error("Usage: pier-server two-factor off <handle>");
    process.exitCode = 2;
    return;
  }
  const name = handle.replace(/^@/, "");
  return change(
    (tx) => turnOffTwoFactorByHandle(tx, handle),
    (wasOn) => (wasOn ? `Turned off two-factor sign-in for @${name}: the password alone signs in now.` : `@${name} did not have two-factor sign-in on. Nothing changed.`),
  );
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
if (args.includes("--help") || args.includes("-h") || command === "--help" || command === "-h" || command === "help") {
  // Before anything reads DATABASE_URL or the database.
  console.log(USAGE);
  process.exit(0);
}
try {
  await runCommand(command, args);
} catch (error) {
  // An option mistyped: say which, and how the commands go, rather than a stack.
  if (!(error instanceof Error && "code" in error && typeof error.code === "string" && error.code.startsWith("ERR_PARSE_ARGS_"))) throw error;
  console.error(`${error.message}\n\n${USAGE}`);
  process.exitCode = 2;
}

async function runCommand(name: string, rest: string[]): Promise<void> {
  switch (name) {
    case "serve":
      await runServer();
      break;
    case "migrate":
      await migrateDatabase(databaseUrl());
      console.log("Migrations applied.");
      break;
    case "bootstrap":
      await runBootstrap(rest);
      break;
    case "password":
      await runPassword(rest);
      break;
    case "two-factor":
      await runTwoFactor(rest);
      break;
    case "agent":
      await runAgent(rest);
      break;
    case "runner":
      await runRunner(rest);
      break;
    case "channel":
      await runChannel(rest);
      break;
    default:
      console.error(USAGE);
      process.exitCode = 2;
  }
}
