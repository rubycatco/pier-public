/**
 * Databases and fixtures for tests. Not imported by production code.
 *
 * Two speeds (docs/SUBSTRATE_AND_STACK.md §3.2):
 * - `createPgliteDatabase` runs Postgres in-process on a single connection. Use it
 *   for everything that needs no second connection.
 * - `createRealPgDatabase` creates a throwaway database on a real server. Use it
 *   in `*.realPg.test.ts` for locking and concurrency, which one connection cannot show.
 */

import { randomUUID } from "node:crypto";
import { openAsBlob } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { PGlite } from "@electric-sql/pglite";
import { and, asc, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import pg from "pg";

import type { ActorKind, DocStatus, RunStatus, TaskMergedPrDto } from "@pier/shared/protocol";

import { generateToken, hashToken, issueActorToken } from "../auth/tokens.ts";
import { connectDatabase, type Database, type DbPool, type DbTx } from "./client.ts";
import { MIGRATIONS_FOLDER, migrateDatabase } from "./migrations.ts";
import * as schema from "./schema.ts";
import { testSnapshot } from "./testSnapshot.ts";
import { threadOfKnownMessage } from "../conversations/access.ts";
import { follow } from "../conversations/readState.ts";
import { appendMessage } from "../messages/appendMessage.ts";
import { BY_SERVER } from "../messages/byServer.ts";
import { ASKS_KEY } from "../obligations/owedBy.ts";
import { WAITING_NOTE_KEY, WAITING_ON_KEY } from "../tasks/asks.ts";
import { PR_RESULT_KEY } from "../tasks/prWatch.ts";
import { TASK_CHANGE_KEY } from "../tasks/taskChange.ts";

/** The database that deploy/docker-compose.yml provides. */
export const DEV_DATABASE_URL = "postgres://pier:pier@127.0.0.1:54329/pier";

/** Tests of migrations must start empty even when the run has already made a snapshot. */
interface DatabaseOptions {
  readonly fromEmpty?: boolean;
}

async function openPglite(snapshot?: string) {
  const client = snapshot ? new PGlite({ loadDataDir: await openAsBlob(snapshot) }) : new PGlite();
  const db = drizzle({ client, schema });
  await client.waitReady;
  if (!snapshot) {
    try {
      await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
      for (const statement of NO_SWITCH_TO_MAKE) await db.execute(sql.raw(statement));
    } catch (error) {
      await client.close();
      throw error;
    }
  }
  return { client, db };
}

export async function dumpPgliteDatabase(): Promise<Blob> {
  const { client } = await openPglite();
  try {
    return await client.dumpDataDir("none");
  } finally {
    await client.close();
  }
}

export async function createPgliteDatabase({ fromEmpty }: DatabaseOptions = {}): Promise<Database> {
  const { client, db } = await openPglite(fromEmpty ? undefined : testSnapshot.pglite);
  return { db, close: () => client.close() };
}

/** A database made for a test has no switch to make (obligations/switch.ts) unless the test marks it so. */
const NO_SWITCH_TO_MAKE = [`COMMENT ON TABLE "obligations" IS NULL`, `COMMENT ON COLUMN "obligations"."given_run_id" IS NULL`];

/**
 * Empties every table but the two that hold what a server makes for itself (`push_identity`, `github_webhook_secret`).
 * For a test file whose tests each need a world of their own and cannot afford a database each: one that looks at every
 * Run or every agent.
 */
export async function emptyDatabase(db: DbPool): Promise<void> {
  // Everything else hangs from the first three by foreign keys.
  await db.execute(sql`TRUNCATE ${schema.actors}, ${schema.runners}, ${schema.conversations}, ${schema.releaseAnnouncements} CASCADE`);
}

export interface RealPgDatabase {
  readonly name: string;
  readonly url: string;
  /** Opens another pool on the same database; each pool is its own set of connections. */
  connect(options?: Parameters<typeof connectDatabase>[1]): Database;
  /** Closes every pool opened through `connect` and drops the database. */
  drop(): Promise<void>;
}

/**
 * Returns the URL when its Postgres server is on this machine, and throws otherwise.
 *
 * Tests create and drop databases on the server, so a `DATABASE_URL` left over from
 * working with a deployment must never reach one. The message leaves the URL out:
 * it may hold a password, also in its query.
 */
export function localTestServerUrl(serverUrl: string): string {
  let url: URL;
  try {
    url = new URL(serverUrl);
  } catch {
    return refuse("it is not a URL");
  }
  if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") return refuse("it is not a postgres:// URL");

  // pg takes the host from the `host` parameter when there is one, and from PGHOST when it finds none.
  const hostParameters = url.searchParams.getAll("host");
  if (hostParameters.length > 1) return refuse("it names more than one host");
  const host = (hostParameters[0] ?? url.hostname).toLowerCase();
  if (host === "") return refuse("it names no host");

  const isSocketDirectory = hostParameters.length === 1 && host.startsWith("/");
  const isLoopback = host === "localhost" || host === "[::1]" || host === "::1" || isLoopbackIpv4(host);
  if (!isSocketDirectory && !isLoopback) return refuse("its host is not this machine");
  return serverUrl;
}

function refuse(why: string): never {
  throw new Error(
    `Refusing to run tests against DATABASE_URL: ${why}. Tests create and drop databases on that server, ` +
      "so it must be on this machine (localhost, 127.0.0.0/8, ::1 or a Unix socket directory in `?host=`). " +
      "Unset DATABASE_URL to use the server from `docker compose -f deploy/docker-compose.yml up -d --wait`, or, " +
      "without the compose plugin, from `docker run -d --rm -e POSTGRES_USER=pier -e POSTGRES_PASSWORD=pier " +
      "-e POSTGRES_DB=pier -p 127.0.0.1:54329:5432 postgres:17-alpine`.",
  );
}

function isLoopbackIpv4(host: string): boolean {
  const parts = host.split(".");
  return parts.length === 4 && parts[0] === "127" && parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255);
}

/** Applies one migration's statements as the migrator does, in the caller's transaction, whichever came after it. */
export async function applyMigration(tx: DbTx, tag: string): Promise<void> {
  const text = await readFile(join(MIGRATIONS_FOLDER, `${tag}.sql`), "utf8");
  for (const statement of text.split("--> statement-breakpoint")) await tx.execute(sql.raw(statement));
}

/** Creates a fresh database on the local server at `DATABASE_URL` by copying the run's template or applying the migrations. */
export async function createRealPgDatabase({ fromEmpty }: DatabaseOptions = {}): Promise<RealPgDatabase> {
  const serverUrl = localTestServerUrl(process.env.DATABASE_URL ?? DEV_DATABASE_URL);
  const name = `pier_test_${randomUUID().replaceAll("-", "")}`;

  const runOnServer = async (statement: string, values: unknown[] = []): Promise<unknown[]> => {
    const admin = new pg.Client({ connectionString: serverUrl });
    try {
      await admin.connect();
    } catch (cause) {
      throw new Error(
        `Cannot reach Postgres at ${redactPassword(serverUrl)}. Start it with ` +
          "`docker compose -f deploy/docker-compose.yml up -d --wait`, or point DATABASE_URL at a server on this machine.",
        { cause },
      );
    }
    try {
      return (await admin.query(statement, values)).rows;
    } finally {
      await admin.end();
    }
  };

  const template = fromEmpty ? undefined : testSnapshot.postgres;
  const databaseUrl = new URL(serverUrl);
  databaseUrl.pathname = `/${name}`;
  await runOnServer(`CREATE DATABASE "${name}"` + (template ? ` TEMPLATE ${pg.escapeIdentifier(template)}` : ""));
  if (!template) {
    try {
      await migrateDatabase(databaseUrl.href);
      const migrated = new pg.Client({ connectionString: databaseUrl.href });
      await migrated.connect();
      try {
        for (const statement of NO_SWITCH_TO_MAKE) await migrated.query(statement);
      } finally {
        await migrated.end();
      }
    } catch (error) {
      await runOnServer(`DROP DATABASE "${name}" WITH (FORCE)`);
      throw error;
    }
  }

  const opened: Database[] = [];
  return {
    name,
    url: databaseUrl.href,
    connect(options) {
      const database = connectDatabase(databaseUrl.href, options);
      opened.push(database);
      return database;
    },
    async drop() {
      await Promise.all(opened.map((database) => database.close()));
      // A pool's end() resolves before its connections have closed. Dropping with FORCE meanwhile
      // terminates them, and each one being closed then raises an error nothing listens for.
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        const left = await runOnServer("SELECT 1 FROM pg_stat_activity WHERE datname = $1", [name]);
        if (left.length === 0) break;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      await runOnServer(`DROP DATABASE "${name}" WITH (FORCE)`);
    },
  };
}

/**
 * Resolves once some backend is blocked waiting for a lock of the given kind: the
 * moment a test knows another transaction has reached a lock that is held.
 * `advisory` is a conversation lock; `transactionid` is a row that an open
 * transaction has changed. Run such tests in a database of their own.
 */
export async function untilABackendWaitsForLock(
  observer: pg.Client,
  locktype: "advisory" | "transactionid",
): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    const { rows } = await observer.query(
      `SELECT 1 FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
        WHERE l.locktype = $1 AND NOT l.granted AND a.datname = current_database()`,
      [locktype],
    );
    if (rows.length > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`No backend started waiting for a ${locktype} lock within 5 seconds`);
}

function redactPassword(databaseUrl: string): string {
  const url = new URL(databaseUrl);
  if (url.password !== "") url.password = "***";
  return url.href;
}

export interface TestActor {
  readonly id: string;
  readonly handle: string;
  /** API token of the actor. */
  readonly token: string;
}

/** An actor with a working API token and a random handle unless `values` names one. */
export async function createActor(
  tx: DbTx,
  kind: ActorKind,
  values: Partial<typeof schema.actors.$inferInsert> = {},
): Promise<TestActor> {
  const handle = values.handle ?? `${kind}-${randomUUID().slice(0, 8)}`;
  const actor = firstRow(
    await tx
      .insert(schema.actors)
      .values({ kind, displayName: handle, ...values, handle })
      .returning({ id: schema.actors.id }),
  );
  return { id: actor.id, handle, token: await issueActorToken(tx, actor.id) };
}

/** A conversation with the given members. Channels get a random name unless one is given. */
export async function createConversation(
  tx: DbTx,
  values: typeof schema.conversations.$inferInsert,
  memberIds: readonly string[] = [],
): Promise<{ readonly id: string; readonly name: string | null }> {
  const named = values.kind === "channel" || values.kind === "private";
  const conversation = firstRow(
    await tx
      .insert(schema.conversations)
      .values({ ...(named ? { name: `${values.kind}-${randomUUID().slice(0, 8)}` } : {}), ...values })
      .returning({ id: schema.conversations.id, name: schema.conversations.name }),
  );
  if (memberIds.length > 0) {
    await tx
      .insert(schema.conversationMembers)
      .values(memberIds.map((actorId) => ({ conversationId: conversation.id, actorId })));
  }
  return conversation;
}

export interface Workspace {
  readonly ownerId: string;
  readonly runnerId: string;
  readonly agentId: string;
  readonly channelId: string;
  readonly owner: TestActor;
  readonly agent: TestActor;
  readonly channelName: string;
  /** Token of the owner's runner, as its daemon would hold it. */
  readonly runnerToken: string;
}

/** Fixed names for `seedWorkspace`, for a world a person looks at (the screenshot script). */
export interface WorkspaceNames {
  readonly owner?: string;
  readonly agent?: string;
  readonly channel?: string;
}

/**
 * The smallest useful world: a human owner, their local runner, an agent that
 * runs on it, and a public channel both are members of. Handles and names are
 * random unless `names` gives them, so a test can seed several workspaces in one database.
 */
export async function seedWorkspace(tx: DbTx, names: WorkspaceNames = {}): Promise<Workspace> {
  const owner = await createActor(tx, "human", { role: "owner", ...(names.owner === undefined ? {} : { handle: names.owner }) });
  const runnerToken = generateToken("pier_rnr");
  const runner = firstRow(
    await tx
      .insert(schema.runners)
      .values({
        name: `laptop-${owner.handle}`,
        kind: "local_daemon",
        tokenHash: hashToken(runnerToken),
        ownerActorId: owner.id,
      })
      .returning({ id: schema.runners.id }),
  );
  const agent = await createActor(tx, "agent", {
    defaultRunnerId: runner.id,
    runtime: "claude",
    ...(names.agent === undefined ? {} : { handle: names.agent }),
  });
  const channel = await createConversation(
    tx,
    { kind: "channel", ...(names.channel === undefined ? {} : { name: names.channel }) },
    [owner.id, agent.id],
  );

  return {
    ownerId: owner.id,
    runnerId: runner.id,
    agentId: agent.id,
    channelId: channel.id,
    owner,
    agent,
    channelName: channel.name ?? "",
    runnerToken,
  };
}

/**
 * A Run of the workspace's agent in its channel, as the server will create one
 * when it wakes the agent. `asRun` gives the credentials its daemon would send.
 */
export async function startRun(
  tx: DbTx,
  workspace: Workspace,
  values: Partial<typeof schema.runs.$inferInsert> = {},
): Promise<{ readonly id: string; readonly asRun: { readonly token: string; readonly runId: string } }> {
  const run = firstRow(
    await tx
      .insert(schema.runs)
      .values({
        agentId: workspace.agentId,
        targetConversationId: workspace.channelId,
        runnerId: workspace.runnerId,
        status: "running",
        ...values,
      })
      .returning({ id: schema.runs.id }),
  );
  return { id: run.id, asRun: { token: workspace.runnerToken, runId: run.id } };
}

/** The single row a statement was expected to return. */
export function firstRow<T>(rows: readonly T[]): T {
  const [row] = rows;
  if (row === undefined) throw new Error("Expected the statement to return a row");
  return row;
}

/**
 * Resolves with the name of the constraint the statement violated, or fails if
 * the statement succeeded or failed for another reason.
 */
export async function violatedConstraint(statement: Promise<unknown>): Promise<string> {
  let error: unknown;
  try {
    await statement;
  } catch (thrown) {
    error = thrown;
  }
  if (error === undefined) {
    throw new Error("Expected a constraint violation, but the statement succeeded");
  }
  // Drizzle wraps driver errors; the Postgres fields are on the cause.
  for (let current: unknown = error; current instanceof Error; current = current.cause) {
    const constraint = (current as { constraint?: unknown }).constraint;
    if (typeof constraint === "string") return constraint;
  }
  throw new Error("Expected a constraint violation", { cause: error });
}

/** Puts a Run in the given status, as the server does when it ends or fences one. */
export async function setRunStatus(db: DbPool, runId: string, status: RunStatus): Promise<void> {
  await db.update(schema.runs).set({ status }).where(eq(schema.runs.id, runId));
}

/** Has the database refuse to store the end of any numbered turn, until what it returns is called. */
export async function refuseTurnEnds(db: DbPool): Promise<() => Promise<void>> {
  await db.execute(sql`ALTER TABLE run_turn_usage ADD CONSTRAINT refused_for_a_test CHECK (false) NOT VALID`);
  return async () => {
    await db.execute(sql`ALTER TABLE run_turn_usage DROP CONSTRAINT IF EXISTS refused_for_a_test`);
  };
}

/** Has the database refuse to drop any usage read of a computer's runtime, until what it returns is called. */
export async function refuseUsageDrops(db: DbPool): Promise<() => Promise<void>> {
  await db.execute(sql`CREATE FUNCTION refuse_for_a_test() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused for a test'; END $$`);
  await db.execute(sql`CREATE TRIGGER refused_for_a_test BEFORE DELETE ON runtime_usage_snapshots FOR EACH ROW EXECUTE FUNCTION refuse_for_a_test()`);
  return async () => {
    await db.execute(sql`DROP FUNCTION IF EXISTS refuse_for_a_test CASCADE`);
  };
}

/** Puts a Doc in the given status, such as `archived` for tests of archived-Doc handling. */
export async function setDocStatus(db: DbPool, docId: string, status: DocStatus): Promise<void> {
  await db.update(schema.docs).set({ status }).where(eq(schema.docs.id, docId));
}

/** Records pull requests as merged with the Task `T-<number>`, as its daemons would have reported when it was done. */
export async function setTaskMergedPrs(db: DbPool, taskNumber: number, prs: TaskMergedPrDto[]): Promise<void> {
  await db.update(schema.tasks).set({ mergedPrs: prs }).where(eq(schema.tasks.taskNumber, taskNumber));
}

/**
 * Says in the workroom of `T-<number>` what Pier read of a pull request, as `prWatch.ts` does: `key` as it writes
 * it, such as `review:code:<head>:completed`.
 */
export async function sayPrResult(db: DbPool, taskNumber: number, pr: string, key: string, head: string, content: string): Promise<void> {
  await sayTaskEvent(db, taskNumber, content, { ...BY_SERVER, [PR_RESULT_KEY]: { pr, key, head, asked_at: new Date().toISOString() } });
}

/** The id of `T-<number>`, for calls that take one. */
export async function taskIdOf(db: DbPool, taskNumber: number): Promise<string> {
  return firstRow(await db.select({ id: schema.tasks.id }).from(schema.tasks).where(eq(schema.tasks.taskNumber, taskNumber))).id;
}

/** An event in the workroom of `T-<number>` in its assignee's name, such as a wake it set or came back from. */
export async function sayTaskEvent(db: DbPool, taskNumber: number, content: string, metadata: Record<string, unknown> = {}): Promise<void> {
  await db.transaction(async (tx) => {
    const [task] = await tx
      .select({ workroom: schema.tasks.workroomConversationId, assignee: schema.tasks.assigneeId })
      .from(schema.tasks)
      .where(eq(schema.tasks.taskNumber, taskNumber));
    if (task?.assignee == null) throw new Error(`T-${taskNumber} has nobody to say it to`);
    await appendMessage(tx, {
      conversationId: task.workroom,
      senderId: task.assignee,
      kind: "event",
      content,
      metadata,
      countsUnread: false,
      breaksFreshness: false,
    });
  });
}

/**
 * Words the sentence of every change to the Task of this workroom anew, as a later release may, into one that says something
 * else: what the server decides by such an event is not to change with it (tasks/taskChange.ts).
 */
export async function rewordChanges(db: DbPool, workroomId: string): Promise<void> {
  await db
    .update(schema.messages)
    .set({ content: "canceled → todo; no longer asks [1]" })
    .where(and(eq(schema.messages.conversationId, workroomId), sql`${schema.messages.metadata} ? ${TASK_CHANGE_KEY}::text`));
}

/**
 * Leaves the Task as one that waits since before its question was kept with it (tasks/asks.ts): its own fields say what it
 * asks and whom, a sentence of its workroom says it too, and nothing ties the two together.
 */
export async function untieQuestions(db: DbPool, taskId: string): Promise<void> {
  const [task] = await db.update(schema.tasks).set({ waitingEventId: null }).where(eq(schema.tasks.id, taskId)).returning();
  const kept = [TASK_CHANGE_KEY, ASKS_KEY, WAITING_ON_KEY, WAITING_NOTE_KEY];
  await db
    .update(schema.messages)
    .set({ metadata: sql`${schema.messages.metadata} - ${sql.param(kept)}::text[]` })
    .where(eq(schema.messages.conversationId, task!.workroomConversationId));
  await db.delete(schema.obligations).where(eq(schema.obligations.taskId, taskId));
}

// --- Looking at what the server stored, for tests outside this package ---

/** A conversation's messages in order, with their sender's handle. */
export function messagesOf(db: DbPool, conversationId: string) {
  return db
    .select({
      seq: schema.messages.convSeq,
      sender: schema.actors.handle,
      kind: schema.messages.kind,
      content: schema.messages.content,
      wakeDepth: schema.messages.wakeDepth,
    })
    .from(schema.messages)
    .innerJoin(schema.actors, eq(schema.actors.id, schema.messages.senderId))
    .where(eq(schema.messages.conversationId, conversationId))
    .orderBy(asc(schema.messages.convSeq));
}

/** Every Run, oldest first. */
/** The messages in the thread under a conversation's message `seq`, in order; none while it has no thread. */
export async function threadMessagesOf(db: DbPool, conversationId: string, seq: number) {
  const [thread] = await db
    .select({ id: schema.conversations.id })
    .from(schema.conversations)
    .innerJoin(schema.messages, eq(schema.messages.id, schema.conversations.parentMessageId))
    .where(and(eq(schema.conversations.kind, "thread"), eq(schema.messages.conversationId, conversationId), eq(schema.messages.convSeq, seq)));
  return thread === undefined ? [] : messagesOf(db, thread.id);
}

export function runsOf(db: DbPool) {
  return db.select().from(schema.runs).orderBy(asc(schema.runs.startedAt), asc(schema.runs.id));
}

/** The actor's read cursors, one per conversation it has a position in. */
export function readStatesOf(db: DbPool, actorId: string) {
  return db.select().from(schema.readStates).where(eq(schema.readStates.actorId, actorId));
}

export async function actorRow(db: DbPool, actorId: string) {
  return firstRow(await db.select().from(schema.actors).where(eq(schema.actors.id, actorId)));
}

/** Changes the runtime an agent's Runs use, such as `claude` or `codex`. */
/** `model` is the runtime's own model name; without it the runtime uses its configured default. */
export async function setAgentRuntime(db: DbPool, agentId: string, runtime: string, model?: string): Promise<void> {
  await db
    .update(schema.actors)
    .set({ runtime, model: model ?? null })
    .where(eq(schema.actors.id, agentId));
}

/**
 * A reply in the thread under message `rootSeq` of direct conversation `dmId`, written as T-184 let one be written
 * until T-669 ended threads under direct messages: the thread is made if it has none yet, with both of the two
 * following it. For tests of what is kept of such threads, which nobody can write to through the API any more.
 */
export async function legacyDirectReply(
  tx: DbTx,
  dmId: string,
  rootSeq: number,
  reply: { readonly senderId: string; readonly content: string; readonly mentions?: readonly string[] },
): Promise<{ readonly id: string; readonly conversationId: string; readonly convSeq: number }> {
  const [rootMessage] = await tx
    .select({ id: schema.messages.id, senderId: schema.messages.senderId })
    .from(schema.messages)
    .where(and(eq(schema.messages.conversationId, dmId), eq(schema.messages.convSeq, rootSeq)));
  if (rootMessage === undefined) throw new Error(`No message ${rootSeq} in ${dmId}`);
  const thread = await threadOfKnownMessage(tx, dmId, rootMessage);
  if (thread.created) {
    const two = await tx
      .select({ actorId: schema.conversationMembers.actorId })
      .from(schema.conversationMembers)
      .where(eq(schema.conversationMembers.conversationId, dmId));
    await follow(tx, two.map((member) => member.actorId), thread.id);
  }
  const stored = await appendMessage(tx, {
    conversationId: thread.id,
    senderId: reply.senderId,
    kind: "chat",
    content: reply.content,
    mentions: [...(reply.mentions ?? [])],
    countsUnread: true,
    breaksFreshness: true,
  });
  await follow(tx, [reply.senderId, ...(reply.mentions ?? [])], thread.id);
  return { id: stored.id, conversationId: thread.id, convSeq: stored.convSeq };
}

export async function joinConversation(tx: DbTx, conversationId: string, actorId: string): Promise<void> {
  await tx.insert(schema.conversationMembers).values({ conversationId, actorId });
}

/**
 * A Task with its workroom, written straight into the tables: for tests of what
 * hangs on a Task. Tests of Tasks themselves create them through the API.
 */
export async function insertTask(
  tx: DbTx,
  createdBy: string,
  values: Partial<typeof schema.tasks.$inferInsert> & { readonly homeId?: string } = {},
): Promise<{ readonly id: string; readonly number: number; readonly workroomId: string }> {
  const { homeId, ...columns } = values;
  const workroom = await createConversation(tx, { kind: "task", parentConversationId: homeId ?? null });
  const task = firstRow(
    await tx
      .insert(schema.tasks)
      .values({ workroomConversationId: workroom.id, title: "A task", createdBy, ...columns })
      .returning({ id: schema.tasks.id, number: schema.tasks.taskNumber }),
  );
  return { ...task, workroomId: workroom.id };
}

/** Closes a Task with the merged pull requests a daemon would have read for it (T-108). */
export async function closeWithMergedPrs(db: DbPool, taskNumber: number, mergedPrs: readonly TaskMergedPrDto[]): Promise<void> {
  await db.update(schema.tasks).set({ status: "done", mergedPrs: [...mergedPrs] }).where(eq(schema.tasks.taskNumber, taskNumber));
}

/** Has the agent watch the channel from its start, as `pier watch` does. */
export async function watchFromStart(db: DbPool, conversationId: string, agentId: string): Promise<void> {
  await db
    .update(schema.conversationMembers)
    .set({ watchFromSeq: 0 })
    .where(and(eq(schema.conversationMembers.conversationId, conversationId), eq(schema.conversationMembers.actorId, agentId)));
}
