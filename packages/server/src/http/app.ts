import { sql } from "drizzle-orm";

import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { getCookie } from "hono/cookie";

import { pairingClaimBodySchema, pairingStartBodySchema, parseWith, searchQuerySchema } from "@pier/shared/core";
import {
  RUN_ID_HEADER,
  SESSION_COOKIE,
  SESSION_KEY_HEADER,
  type MessageDto,
  type NotWoken,
} from "@pier/shared/protocol";

import { callerKind, captureRoute, noteCaller, noteFailure, noteUnmatched } from "../slowOperations.ts";
import type { RunnerLiveness } from "../admin.ts";
import { serveAttachments } from "../attachments/attachments.ts";
import { diskStore, type FileStore } from "../attachments/store.ts";
import type { BackgroundRegistry } from "../background/backgroundRegistry.ts";
import type { RunActivityReader } from "../runs/runActivity.ts";
import type { WaitingWakesReader } from "../runs/waitingWakes.ts";
import type { RunLogs } from "../runs/runLogs.ts";
import type { TaskPrs } from "../tasks/taskPrs.ts";
import type { SideQuestions } from "../runs/sideQuestions.ts";
import type { Panels } from "../panels/service.ts";
import type { RuntimeAccounts } from "../runs/runtimeAccounts.ts";
import type { RuntimeUsage } from "../runs/runtimeUsage.ts";
import { claimPairing, PAIRING_MINUTES, startPairing } from "../auth/runnerPairing.ts";
import { authenticate, type Actor } from "../auth/tokens.ts";
import type { TwoFactorKey } from "../auth/twoFactorKey.ts";
import { serveEmail } from "../auth/emailRoutes.ts";
import type { EmailSender } from "../email/sender.ts";
import { serveTwoFactor } from "../auth/twoFactorRoutes.ts";
import { requireOwnOrigin, requireOwnPageRead, serveWebLogin } from "../auth/webLogin.ts";
import { actorOfSession } from "../auth/webSessions.ts";
import type { DbPool, DbTx } from "../db/client.ts";
import { ApiError, PairingNotFoundError } from "../errors.ts";
import {
  isPublicPreviewPath,
  publicPreviewErrorResponse,
  servePublicPreviews,
  type PublicPreviewOptions,
} from "../docs/publicPreview.ts";
import { servePushSettings } from "../push/routes.ts";
import { search } from "../search/search.ts";
import type { MemoryRoot } from "../memory/sharedMemory.ts";
import { serveMemoryRepositories } from "../memory/memoryRepositories.ts";
import { sayWhoIsArchived, sayWhoWasNotWoken } from "../runs/notWoken.ts";
import type { EndedRun } from "../runs/runLifecycle.ts";
import type { TaskChange } from "../tasks/updateTask.ts";
import { DEFAULT_WAKE_LIMITS, type WakeLimits } from "../wakes/wakes.ts";
import type { RuntimeRelease } from "../release.ts";
import { serveActors } from "./actorRoutes.ts";
import { serveAgents } from "./agentRoutes.ts";
import { apiV1 } from "./apiV1.ts";
import { serveChannels } from "./channelRoutes.ts";
import { serveRuntimeAccounts } from "./runtimeAccountRoutes.ts";
import { serveAgentMcp } from "./agentMcpRoutes.ts";
import { serveConversationUsage } from "./conversationUsageRoutes.ts";
import { serveDocs } from "./docsRoutes.ts";
import { serveInbox } from "./inboxRoutes.ts";
import { serveManual } from "./manualRoutes.ts";
import { serveMessages } from "./messageRoutes.ts";
import { NO_MCP_CONNECTIONS, type McpConnections } from "../mcp/connections.ts";
import { serveMcp } from "./mcpRoutes.ts";
import { httpMcpUpstream, type McpUpstream } from "../mcp/upstream.ts";
import { serveLater } from "./laterRoutes.ts";
import { serveSaved } from "./savedRoutes.ts";
import { serveSidebar } from "./sidebarRoutes.ts";
import { serveRefs } from "./refsRoutes.ts";
import { serveRequests } from "./requestRoutes.ts";
import { serveRunners } from "./runnerRoutes.ts";
import { serveRuns } from "./runRoutes.ts";
import { servePanels } from "./panelRoutes.ts";
import { serveTasks } from "./taskRoutes.ts";
import { serveWakes } from "./wakeRoutes.ts";
import { serveInstallScript } from "../install/installScript.ts";
import { serveRunnerPackage, type RunnerPackage } from "./runnerPackage.ts";
import { serveRunnerControl, type RunnerPauses } from "./runnerControl.ts";
import { errorBody, jsonBody, valid, type Env } from "./requestHelpers.ts";
import { leadershipLostIn } from "../ha/writeFence.ts";
import { serveWebPage } from "./webPage.ts";
import { serveGithubSetup, serveGithubWebhook, type GithubWebhookDependencies } from "./githubRoutes.ts";

export interface AppDependencies {
  readonly db: DbPool;
  readonly release?: RuntimeRelease | undefined;
  readonly runnerPackage?: RunnerPackage | undefined;
  /** True once the process has been asked to stop; readiness then fails. */
  readonly isDraining: () => boolean;
  /** Called after a new message has been committed. */
  readonly onMessageSent?: (message: MessageDto) => void;
  /** After a change to Docs: with `actorId` to that actor's pins only, with `doc` to that one Doc alone (T-700). */
  readonly onDocChanged?: (actorId?: string, doc?: { readonly ref: string; readonly conversationId: string }) => void;
  /** Called after an actor's profile changed (such as their avatar seed). */
  readonly onActorsChanged?: (actorId?: string) => void;
  /** Called after channels or an actor's personal channel pins changed. */
  readonly onChannelsChanged?: (actorId?: string) => void;
  /** Called after a channel was archived or unarchived: tells only those who may see it. */
  readonly onChannelArchivedChanged?: (conversationId: string) => void;
  /**
   * Called after whom a message in a conversation reaches changed in a way its pages are not told in full: someone
   * began or stopped watching a channel or following a thread with nothing recorded, or joined or left a channel (its
   * event reaches the channel, not drafts in its threads or the list of who is in it). Tells only those who may see
   * it (T-1137).
   */
  readonly onReachChanged?: (conversationId: string) => void;
  /** Called after an actor's personal unread counts or inbox state changed. */
  readonly onInboxChanged?: (actorId: string) => void;
  /** A person put off what waits on them, or brought it back (inbox/later.ts): their inbox and the Tasks changed. */
  readonly onLaterChanged?: (actorId: string) => void;
  /** A channel was renamed: the pages that list it fetch the list again. */
  readonly onChannelRenamed?: (conversationId: string) => void;
  /** Called after receipts of messages in the conversation changed: someone they were meant for read them. */
  readonly onReceiptsChanged?: (conversationId: string) => void;
  /** The background processes of the connected machines. Without it the API lists none. */
  readonly background?: BackgroundRegistry;
  /** Runs' transcripts, asked of their daemons. Without it there are none to read. */
  readonly runLogs?: RunLogs;
  /** Reads a Task's open pull requests from its daemons before it is done. Without it they are not checked. */
  readonly taskPrs?: TaskPrs;
  readonly sideQuestions?: SideQuestions;
  readonly panels?: Panels;
  /** The runtimes' account usage, asked of the computers' daemons. Without it there is none to read. */
  readonly runtimeUsage?: RuntimeUsage;
  readonly runtimeAccounts?: RuntimeAccounts;
  /** Ephemeral one-line summaries of what live Runs are doing right now. */
  readonly runActivity?: RunActivityReader;
  /** What needs an agent but got no Run in the orchestrator's last pass. Without it nothing is listed as waiting. */
  readonly waitingWakes?: WaitingWakesReader;
  /** Whether a runner's daemon is connected now. Without it every runner is listed as offline. */
  readonly isRunnerOnline?: (runnerId: string) => boolean;
  /** Pausing runners, and whether each is given work (the orchestrator). Without it none is paused, and none is given work. */
  readonly runnerPauses?: RunnerPauses;
  /** Fallback `task_slots` when `runners.config.task_slots` is unset; defaults to `DEFAULT_TASK_SLOTS`. */
  readonly defaultTaskSlots?: number | undefined;
  /** Called after an owner changes a runner's settings, such as `task_slots`, so queued work can start at once. */
  readonly onRunnerChanged?: (() => void) | undefined;
  /** Called after a person stopped a Run: its daemon is to clean up its processes. */
  readonly onRunEnded?: (run: EndedRun) => void;
  /** Called after live Runs or live headless panel runs changed. */
  readonly onRunsChanged?: (() => void) | undefined;
  /** Called after a Task has been created or changed, with what followed from it. */
  readonly onTaskChanged?: (change: TaskChange) => void;
  /** How often agents may wake agents and themselves, and how far ahead and how many wakes an agent may set. */
  readonly wakeLimits?: WakeLimits | undefined;
  /** The time, as the orchestrator tells it: a wake is due by the clock it was set by. */
  readonly now?: (() => Date) | undefined;
  /** Directory of the built web page (`packages/web/dist`). Without it the server is the API alone. */
  readonly webRoot?: string | undefined;
  /** Local directory or shared repository checkout. Omit to disable memory. */
  readonly memoryRoot?: MemoryRoot | undefined;
  /** The key two-factor sign-in's secrets are encrypted with (auth/twoFactorKey.ts). Without it two-factor sign-in cannot be turned on. */
  readonly twoFactorKey?: TwoFactorKey | undefined;
  /** How the server sends email (email/sender.ts). Without it, or twoFactorKey, nothing that emails is offered. */
  readonly emailSender?: EmailSender | undefined;
  /** Directory attachments are kept in. Without it, or attachmentStore, the server takes none. */
  readonly attachmentsRoot?: string | undefined;
  /** Where attachments are kept, when not in attachmentsRoot: a bucket (attachments/store.ts). */
  readonly attachmentStore?: FileStore | undefined;
  /** The remote MCP servers this server calls for agents (mcp/connections.ts). Without it there is none. */
  readonly mcp?: McpConnections | undefined;
  /** How those servers are called (mcp/upstream.ts). Without it, over HTTP. */
  readonly mcpUpstream?: McpUpstream | undefined;
  /** Which secret GitHub's deliveries are checked with, and what a signed one rings (githubRoutes.ts). Without it there are no such routes. */
  readonly githubWebhook?: GithubWebhookDependencies | undefined;
  /** Optional overrides for Doc public preview preflight (used in tests). */
  readonly publicPreviewOptions?: PublicPreviewOptions | undefined;
}

export function createApp({
  db,
  release,
  isDraining,
  onMessageSent,
  onTaskChanged,
  onDocChanged,
  onActorsChanged,
  onChannelsChanged,
  onChannelArchivedChanged,
  onReachChanged,
  onInboxChanged,
  onLaterChanged,
  onChannelRenamed,
  onReceiptsChanged,
  onRunEnded,
  onRunsChanged,
  background,
  runLogs,
  taskPrs,
  sideQuestions,
  panels,
  runtimeUsage,
  runtimeAccounts,
  runActivity,
  waitingWakes,
  isRunnerOnline,
  runnerPauses,
  defaultTaskSlots,
  onRunnerChanged,
  wakeLimits = DEFAULT_WAKE_LIMITS,
  now = () => new Date(),
  webRoot,
  memoryRoot,
  twoFactorKey,
  emailSender,
  attachmentsRoot,
  attachmentStore,
  mcp = NO_MCP_CONNECTIONS,
  mcpUpstream = httpMcpUpstream(),
  runnerPackage,
  publicPreviewOptions,
  githubWebhook,
}: AppDependencies): Hono<Env> {
  const app = new Hono<Env>();
  app.use(captureRoute);

  /**
   * `not_woken` for an answer, when what the request stored would have woken agents and the limit on agents
   * waking agents kept it from doing so. The conversation is told in the same transaction.
   */
  const notWokenBy = async (
    tx: DbTx,
    messageIds: readonly (string | undefined)[],
  ): Promise<{ readonly not_woken?: NotWoken; readonly not_woken_archived?: readonly string[] }> => {
    const ids = messageIds.filter((id) => id !== undefined);
    const notWoken = await sayWhoWasNotWoken(tx, ids, wakeLimits.depthLimit, now());
    // And those that nothing wakes now: archived agents (actors/agentArchive.ts).
    const archived = await sayWhoIsArchived(tx, ids);
    return { ...(notWoken === undefined ? {} : { not_woken: notWoken }), ...(archived === undefined ? {} : { not_woken_archived: archived }) };
  };

  // Liveness: the process answers. Readiness: it can also do its job.
  app.get("/healthz", (c) => c.json({ status: "ok" }));
  app.get("/readyz", async (c) => {
    if (isDraining()) return c.json(errorBody("NOT_READY", "The server is shutting down."), 503);
    try {
      await db.execute(sql`SELECT 1`);
    } catch {
      return c.json(errorBody("NOT_READY", "The database is unreachable."), 503);
    }
    return c.json({ status: "ready" });
  });

  servePublicPreviews(app, { db });
  const signInLimits = serveWebLogin(app, { db, twoFactorKey });
  serveRunnerPackage(app, db, runnerPackage);
  serveInstallScript(app, runnerPackage);
  if (githubWebhook !== undefined) serveGithubWebhook(app, githubWebhook);

  // A computer being added has no token yet: see auth/runnerPairing.ts.
  const smallBody = bodyLimit({
    maxSize: MAX_PAIRING_BODY_BYTES,
    onError: (c) => c.json(errorBody("INVALID_REQUEST", "The request body is too large."), 413),
  });
  app.post("/pair/start", smallBody, async (c) => {
    const { machine } = valid(parseWith(pairingStartBodySchema, await jsonBody(c.req)));
    const started = await startPairing(db, machine);
    if (started === undefined) {
      const message = `Too many computers are waiting to be added. Try again in ${PAIRING_MINUTES} minutes.`;
      return c.json(errorBody("TOO_MANY_ATTEMPTS", message), 429);
    }
    return c.json(started, 201);
  });
  app.post("/pair/claim", smallBody, async (c) => {
    const { pairing_id: pairingId, secret } = valid(parseWith(pairingClaimBodySchema, await jsonBody(c.req)));
    const claimed = await claimPairing(db, { pairingId, secret });
    if (claimed === undefined) throw new PairingNotFoundError("This pairing has expired or was used. Run pier daemon login again.");
    return c.json(claimed);
  });

  const liveness: RunnerLiveness = {
    isOnline: isRunnerOnline ?? (() => false),
    defaultIdleStopMinutes: (id) => runnerPauses?.defaultIdleStopMinutes(id),
    acceptsWork: (runnerId) => runnerPauses?.acceptsWork(runnerId) ?? false,
    drainOf: (runnerId) => runnerPauses?.drainOf(runnerId),
    resetsInFlight: (runnerId) => runtimeUsage?.resetsInFlight(runnerId) ?? 0,
    defaultTaskSlots,
  };
  // A runner's own daemon, by its runner token (runnerControl.ts).
  serveRunnerControl(app, { db, liveness, pauses: runnerPauses, readJson: (c) => jsonBody(c.req) });

  app.on(...apiV1.discoverVersion.route, (c) => c.json({ product: "pier", api_majors: [1], capabilities: [], ...release?.build }));

  // A token in `Authorization` (the CLI, the daemon), or else the web page's sign-in cookie.
  app.use("/api/*", async (c, next) => {
    const authorization = c.req.header("authorization");
    let actor: Actor | undefined;
    if (authorization === undefined) {
      actor = await actorOfSession(db, getCookie(c, SESSION_COOKIE), c.req.header(SESSION_KEY_HEADER));
      if (actor !== undefined) (c.req.method === "GET" || c.req.method === "HEAD" ? requireOwnPageRead : requireOwnOrigin)(c);
    } else {
      actor = await authenticate(db, authorization, c.req.header(RUN_ID_HEADER));
    }
    if (actor === undefined) {
      c.header("WWW-Authenticate", "Bearer");
      return c.json(errorBody("UNAUTHENTICATED", "Send a valid token as `Authorization: Bearer <token>`, or sign in."), 401);
    }
    noteCaller(callerKind(actor.kind));
    c.set("actor", actor);
    await next();
  });

  servePushSettings(app, db);
  serveTwoFactor(app, { db, throttle: signInLimits, twoFactorKey });
  serveEmail(app, { db, sender: emailSender, key: twoFactorKey, throttle: signInLimits });
  if (githubWebhook !== undefined) serveGithubSetup(app, githubWebhook);

  serveManual(app, { release });
  serveActors(app, { db, smallBody, onActorsChanged, memoryRoot, now });
  serveInbox(app, { db });
  serveRunners(app, { db, liveness, runtimeUsage, runnerPauses, onRunnerChanged });
  serveAgents(app, { db, now, onActorsChanged, onRunEnded });
  serveChannels(app, { db, now, panels, onMessageSent, onChannelRenamed, onChannelsChanged, onChannelArchivedChanged, onReachChanged, onDocChanged, onRunEnded });
  serveRuns(app, { db, now, runActivity, waitingWakes, isRunnerOnline, runnerPauses, background, runLogs, sideQuestions, panels, onRunEnded, onRunsChanged });
  servePanels(app, { db, panels });
  serveWakes(app, { db, wakeLimits, now, onMessageSent });
  app.get("/api/search", async (c) => c.json(await search(db, c.var.actor, valid(parseWith(searchQuerySchema, c.req.query())))));
  serveRefs(app, { db, release });

  serveMessages(app, { db, onMessageSent, onReceiptsChanged, onInboxChanged, onDocChanged, onActorsChanged, onChannelsChanged, onReachChanged, notWokenBy, wakeDepthLimit: wakeLimits.depthLimit });
  serveTasks(app, { db, now, release, runActivity, waitingWakes, taskPrs, runnerPauses, mcp, publicPreviewOptions, onTaskChanged, onMessageSent, onDocChanged, onRunEnded, onActorsChanged, notWokenBy });
  serveRequests(app, { db, now, onMessageSent, onActorsChanged, onRunEnded });
  serveRuntimeAccounts(app, runtimeAccounts);
  serveSaved(app, { db });
  serveLater(app, { db, onLaterChanged });
  serveMcp(app, { db, mcp, upstream: mcpUpstream, now });
  serveConversationUsage(app, { db, runLogs });
  serveAgentMcp(app, { db, runLogs });
  serveSidebar(app, { db, onChannelsChanged, onActorsChanged, onDocChanged });
  serveDocs(app, { db, onMessageSent, onDocChanged, onInboxChanged, publicPreviewOptions, notWokenBy });

  const attachmentFiles = attachmentStore ?? (attachmentsRoot === undefined ? undefined : diskStore(attachmentsRoot));
  if (attachmentFiles !== undefined) serveAttachments(app, { db, store: attachmentFiles });
  if (memoryRoot !== undefined) serveMemoryRepositories(app, { db, root: memoryRoot });
  if (webRoot !== undefined) serveWebPage(app, webRoot);

  app.notFound((c) => {
    noteUnmatched();
    return c.json(errorBody("NOT_FOUND", `No route for ${c.req.method} ${c.req.path}.`), 404);
  });

  app.onError((caught, c) => {
    // A write refused by the fence of a primary that lost its term comes wrapped by Drizzle (ha/writeFence.ts).
    const error = leadershipLostIn(caught) ?? caught;
    if (error instanceof ApiError) {
      return c.json({ ...errorBody(error.code, error.message), ...error.details }, error.status);
    }
    // One line for the request (slowOperations.ts): the error's class, PG's codes and Pier's frames, never its message,
    // which can carry a query's parameters and so what people wrote.
    noteFailure(error);
    if (isPublicPreviewPath(c.req.path)) return publicPreviewErrorResponse(c.req.method);
    return c.json(errorBody("INTERNAL", "The server failed to handle the request."), 500);
  });

  return app;
}

/** A pairing's request is a few short strings. Anyone may send one, so it is read no further. */
const MAX_PAIRING_BODY_BYTES = 4 * 1024;
