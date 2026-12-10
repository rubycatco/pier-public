import { sql } from "drizzle-orm";

import { Hono, type Context, type MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { getCookie } from "hono/cookie";

import {
  actorsQuerySchema,
  addChannelMembersBodySchema,
  pinChannelBodySchema,
  setChannelGuideBodySchema,
  watchBodySchema,
  approvePairingBodySchema,
  channelsQuerySchema,
  runnerPauseBodySchema,
  createAgentBodySchema,
  createChannelBodySchema,
  renameChannelBodySchema,
  unarchiveChannelBodySchema,
  pairingClaimBodySchema,
  pairingStartBodySchema,
  updateAgentBodySchema,
  updateRunnerBodySchema,
  createDocBodySchema,
  createDocCommentBodySchema,
  listDocCommentsQuerySchema,
  createTaskBodySchema,
  taskAnswerBodySchema,
  taskDecisionBodySchema,
  editDocBodySchema,
  markDocReadBodySchema,
  publishDocBodySchema,
  saveDocPublicationDraftBodySchema,
  submitDocBodySchema,
  updateDocBodySchema,
  updateDocCommentBodySchema,
  listDocsQuerySchema,
  listTasksQuerySchema,
  listWakesQuerySchema,
  markAllReadBodySchema,
  parseWith,
  receiptsQuerySchema,
  searchQuerySchema,
  runLogsQuerySchema,
  wakeTracesQuerySchema,
  sideQuestionBodySchema,
  sideQuestionQuerySchema,
  limitResetBodySchema,
  runtimeUsageQuerySchema,
  recordTaskWorkspaceBodySchema,
  reopenTaskBodySchema,
  setWakeBodySchema,
  debugReportBodySchema,
  updateTaskBodySchema,
} from "@pier/shared/core";
import {
  MAX_SEEN_MESSAGE_IDS,
  RUN_ID_HEADER,
  DEBUG_REPORT_PATH,
  DOC_STATUSES,
  type DocStatus,
  type MarkDocReadResponse,
  type ServerDebugReport,
  SEEN_DOC_STATUS_HEADER,
  SEEN_DOC_VERSION_HEADER,
  SEEN_MESSAGE_IDS_HEADER,
  SEEN_UP_TO_SEQ_HEADER,
  SESSION_COOKIE,
  SESSION_KEY_HEADER,
  type ApiErrorCode,
  type ApiErrorResponse,
  type DocCommentResponse,
  type DocCommentsResponse,
  type DocPublicationStateResponse,
  type PublishDocReviewResponse,
  type SubmitDocResponse,
  type DocResponse,
  type DocsResponse,
  type EditDocResponse,
  type MeResponse,
  type MessageDto,
  type NotWoken,
  type ArchiveChannelResponse,
  type RenameChannelResponse,
  type UnarchiveChannelResponse,
  type ChannelGuideResponse,
  type ChannelMembershipResponse,
  type CreateChannelResponse,
  type WatchResponse,
  type TaskResponse,
  type WakeResponse,
  type WakesResponse,
  type MessageTraceResponse,
  type WakeTracesResponse,
} from "@pier/shared/protocol";

import { requireOwnerOrAdminAgent, requireOwner, requireOwnerWebSession } from "../auth/permissions.ts";
import { getAgentDetails } from "../actors/agentDetails.ts";
import { findListedHome } from "../conversations/access.ts";
import { archiveChannel, unarchiveChannel } from "../conversations/channelArchive.ts";
import { renameChannel } from "../conversations/channelNames.ts";
import {
  addToChannel,
  channelMembers,
  createAgent,
  createChannel,
  listManagedAgents,
  listRunners,
  moveAgent,
  type RunnerLiveness,
  removeFromChannel,
  setAgentModel,
  setAgentRole,
  updateRunner,
} from "../admin.ts";
import { listActors } from "../actors/listActors.ts";
import { updateMyProfile } from "../actors/updateProfile.ts";
import { serveAttachments } from "../attachments/attachments.ts";
import { diskStore, type FileStore } from "../attachments/store.ts";
import type { BackgroundRegistry } from "../background/backgroundRegistry.ts";
import type { RunActivityReader } from "../runs/runActivity.ts";
import type { WaitingWakesReader } from "../runs/waitingWakes.ts";
import type { RunLogs } from "../runs/runLogs.ts";
import { checkPrsBeforeDone, type TaskPrs } from "../tasks/taskPrs.ts";
import type { SideQuestions } from "../runs/sideQuestions.ts";
import type { RuntimeUsage } from "../runs/runtimeUsage.ts";
import { approvePairing, claimPairing, findPairing, PAIRING_MINUTES, startPairing } from "../auth/runnerPairing.ts";
import { authenticate, type Actor } from "../auth/tokens.ts";
import { requireOwnOrigin, requireOwnPageRead, serveWebLogin } from "../auth/webLogin.ts";
import { actorOfSession } from "../auth/webSessions.ts";
import { isUuid } from "../ids.ts";
import type { DbPool, DbTx } from "../db/client.ts";
import { setChannelGuide } from "../conversations/guides.ts";
import { setWatching } from "../conversations/attention.ts";
import { pauseAsOwner, resumeAsOwner } from "../runs/runnerPause.ts";
import { listChannels } from "../conversations/listChannels.ts";
import { setConversationPinned } from "../conversations/pins.ts";
import { listThreads } from "../conversations/listThreads.ts";
import { markAllRead, markRead } from "../conversations/markRead.ts";
import {
  ApiError,
  BackgroundNotFoundError,
  InvalidRequestError,
  PairingNotFoundError,
  RunnerNotFoundError,
  RunnerUnavailableError,
  SideQuestionNotFoundError,
  SideQuestionUnavailableError,
} from "../errors.ts";
import { createDoc, editDoc, submitDoc, updateDoc } from "../docs/changeDoc.ts";
import { createComment, listComments, markDocRead, publishReview, updateComment } from "../docs/comments.ts";
import { getDocContent, listDocs } from "../docs/docView.ts";
import {
  discardDocPublicationDraft,
  formatSafePublicationErrorLog,
  getDocPublicationState,
  isPublicationSensitivePath,
  isPublicPreviewPath,
  publishDocPreview,
  publicPreviewErrorResponse,
  redactPathForLog,
  revokeDocPublicLink,
  saveDocPublicationDraft,
  servePublicPreviews,
  type PublicPreviewOptions,
} from "../docs/publicPreview.ts";
import { getInbox, parseActivityCursor } from "../inbox/getInbox.ts";
import { readMessages } from "../messages/readMessages.ts";
import { readReceipts, type ReceiptChanges } from "../messages/receipts.ts";
import { servePushSettings } from "../push/routes.ts";
import { search } from "../search/search.ts";
import { sendMessage, type SeenCursor } from "../messages/sendMessage.ts";
import { getAgentMemory, getAgentMemoryCommit, getAgentMemoryFile, getAgentMemoryLog } from "../memory/memoryBrowser.ts";
import { serveMemoryRepositories } from "../memory/memoryRepositories.ts";
import { listLiveRuns } from "../runs/listLiveRuns.ts";
import { sayWhoWasNotWoken } from "../runs/notWoken.ts";
import { listTraces, parseTraceCursor, traceOfMessage } from "../runs/wakeTraces.ts";
import type { EndedRun } from "../runs/runLifecycle.ts";
import { stopRunAsked } from "../runs/stopRun.ts";
import { createTask } from "../tasks/createTask.ts";
import { answerTask } from "../tasks/answerTask.ts";
import { decideTask } from "../tasks/decideTask.ts";
import { asksToChangePause } from "../tasks/waitingAction.ts";
import { listTasks } from "../tasks/listTasks.ts";
import { getTask, withTaskRelease } from "../tasks/taskView.ts";
import { updateTask, type TaskChange } from "../tasks/updateTask.ts";
import { recordWorkspace } from "../tasks/workspaces.ts";
import { getAgentUsage } from "../usage/agentUsage.ts";
import { getWorkspaceUsage } from "../usage/workspaceUsage.ts";
import { debugReport } from "../runs/debugReport.ts";
import { cancelWake, DEFAULT_WAKE_LIMITS, listWakes, setWake, type WakeLimits } from "../wakes/wakes.ts";
import { loadManual, manualIndex, type ManualTopic } from "../manual/manual.ts";
import { readChangelog, type RuntimeRelease } from "../release.ts";
import { apiV1 } from "./apiV1.ts";
import { serveInstallScript } from "../install/installScript.ts";
import { serveRunnerPackage, type RunnerPackage } from "./runnerPackage.ts";
import { pauseAnswer, resumeAnswer, serveRunnerControl, type RunnerPauses } from "./runnerControl.ts";
import { serveWebPage } from "./webPage.ts";

export interface AppDependencies {
  readonly db: DbPool;
  readonly release?: RuntimeRelease | undefined;
  readonly runnerPackage?: RunnerPackage | undefined;
  /** True once the process has been asked to stop; readiness then fails. */
  readonly isDraining: () => boolean;
  /** Called after a new message has been committed. */
  readonly onMessageSent?: (message: MessageDto) => void;
  /** Called after a Doc, its text, its comments, or an actor's personal Doc pins changed. */
  readonly onDocChanged?: (actorId?: string) => void;
  /** Called after an actor's profile changed (such as their avatar seed). */
  readonly onActorsChanged?: (actorId?: string) => void;
  /** Called after channels or an actor's personal channel pins changed. */
  readonly onChannelsChanged?: (actorId?: string) => void;
  /** Called after a channel was archived or unarchived: tells only those who may see it. */
  readonly onChannelArchivedChanged?: (conversationId: string) => void;
  /** Called after an actor's personal unread counts or inbox state changed. */
  readonly onInboxChanged?: (actorId: string) => void;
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
  /** The runtimes' account usage, asked of the computers' daemons. Without it there is none to read. */
  readonly runtimeUsage?: RuntimeUsage;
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
  /** Called after a Task has been created or changed, with what followed from it. */
  readonly onTaskChanged?: (change: TaskChange) => void;
  /** How often agents may wake agents and themselves, and how far ahead and how many wakes an agent may set. */
  readonly wakeLimits?: WakeLimits | undefined;
  /** The time, as the orchestrator tells it: a wake is due by the clock it was set by. */
  readonly now?: (() => Date) | undefined;
  /** Directory of the built web page (`packages/web/dist`). Without it the server is the API alone. */
  readonly webRoot?: string | undefined;
  /** Directory the agents' memory repositories are kept in. Without it the server serves none. */
  readonly memoryRoot?: string | undefined;
  /** Directory attachments are kept in. Without it, or attachmentStore, the server takes none. */
  readonly attachmentsRoot?: string | undefined;
  /** Where attachments are kept, when not in attachmentsRoot: a bucket (attachments/store.ts). */
  readonly attachmentStore?: FileStore | undefined;
  /** Optional overrides for Doc public preview preflight (used in tests). */
  readonly publicPreviewOptions?: PublicPreviewOptions | undefined;
}

type Env = { Variables: { actor: Actor } };

/** `GET /api/docs` lists the newest this many. */
const MAX_DOCS_LISTED = 200;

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
  onInboxChanged,
  onChannelRenamed,
  onReceiptsChanged,
  onRunEnded,
  background,
  runLogs,
  taskPrs,
  sideQuestions,
  runtimeUsage,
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
  attachmentsRoot,
  attachmentStore,
  runnerPackage,
  publicPreviewOptions,
}: AppDependencies): Hono<Env> {
  const app = new Hono<Env>();

  /**
   * `not_woken` for an answer, when what the request stored would have woken agents and the limit on agents
   * waking agents kept it from doing so. The conversation is told in the same transaction.
   */
  const notWokenBy = async (tx: DbTx, messageIds: readonly (string | undefined)[]): Promise<{ readonly not_woken?: NotWoken }> => {
    const notWoken = await sayWhoWasNotWoken(tx, messageIds.filter((id) => id !== undefined), wakeLimits.depthLimit, now());
    return notWoken === undefined ? {} : { not_woken: notWoken };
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
  serveWebLogin(app, { db });
  serveRunnerPackage(app, db, runnerPackage);
  serveInstallScript(app, runnerPackage);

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
    acceptsWork: (runnerId) => runnerPauses?.acceptsWork(runnerId) ?? false,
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
    c.set("actor", actor);
    await next();
  });

  servePushSettings(app, db);

  app.on(...apiV1.getChangelog.route, (c) => {
    const { since, audience } = valid(parseWith(apiV1.getChangelog.query, c.req.query()));
    return c.json(readChangelog(release, since, audience));
  });
  // The manual (manual/manual.ts): Markdown, as written, so that `curl` from an older runner reads it too.
  app.get("/api/manual", (c) => markdown(c, manualIndex(manual())));
  app.get("/api/manual/:id", (c) => {
    const id = c.req.param("id");
    const topic = manual().find((entry) => entry.id === id);
    if (topic === undefined) return c.json(errorBody("NOT_FOUND", `The manual has no topic "${id}". \`pier manual\` lists the topics.`), 404);
    return markdown(c, topic.body);
  });
  app.on(...apiV1.getMe.route, (c) => {
    const { id, handle, kind, role, avatarSeed } = c.var.actor;
    const body: MeResponse = { actor: { id, handle, kind, role, avatar_seed: avatarSeed ?? null } };
    return c.json(body);
  });
  app.on(...apiV1.updateMe.route, smallBody, async (c) => {
    const body = valid(parseWith(apiV1.updateMe.body, await jsonBody(c.req)));
    const updated = await db.transaction((tx) => updateMyProfile(tx, c.var.actor, body));
    onActorsChanged?.();
    return c.json(updated);
  });
  app.get("/api/actors", async (c) => {
    const { target } = valid(parseWith(actorsQuerySchema, c.req.query()));
    return c.json(await listActors(db, c.var.actor, target));
  });
  app.get("/api/agents/:handle", async (c) => c.json(await getAgentDetails(db, c.var.actor, c.req.param("handle"))));
  // An agent's memory, read only, for the agent and the workspace's owner (memoryBrowser.ts).
  app.get("/api/agents/:handle/memory", async (c) => c.json(await getAgentMemory(db, c.var.actor, c.req.param("handle"), memoryRoot)));
  app.get("/api/agents/:handle/memory/file", async (c) =>
    c.json(await getAgentMemoryFile(db, c.var.actor, c.req.param("handle"), memoryRoot, { path: c.req.query("path"), rev: c.req.query("rev") })),
  );
  app.get("/api/agents/:handle/memory/log", async (c) =>
    c.json(await getAgentMemoryLog(db, c.var.actor, c.req.param("handle"), memoryRoot, { path: c.req.query("path"), rev: c.req.query("rev") })),
  );
  app.get("/api/agents/:handle/memory/commits/:sha", async (c) =>
    c.json(await getAgentMemoryCommit(db, c.var.actor, c.req.param("handle"), memoryRoot, c.req.param("sha"))),
  );
  app.get("/api/agents/:handle/usage", async (c) =>
    c.json(await getAgentUsage(db, c.var.actor, c.req.param("handle"), { period: c.req.query("period"), group: c.req.query("group") }, now())),
  );
  app.get("/api/usage", async (c) =>
    c.json(await getWorkspaceUsage(db, c.var.actor, { period: c.req.query("period"), tz: c.req.query("tz") }, now())),
  );
  app.on(...apiV1.getInbox.route, async (c) => {
    const query = valid(parseWith(apiV1.getInbox.query, c.req.query()));
    const includeRead = query.include_read === "true";
    if (includeRead && query.kind !== undefined) {
      throw new InvalidRequestError("Use `kind` without `include_read=true`.");
    }
    if (!includeRead && (query.before !== undefined || query.limit !== undefined)) {
      throw new InvalidRequestError("Use `before` and `limit` with `include_read=true`.");
    }
    const before = query.before === undefined ? undefined : parseActivityCursor(query.before);
    if (query.before !== undefined && before === undefined) {
      throw new InvalidRequestError("`before` is not a cursor this server gave.");
    }
    return c.json(await getInbox(db, c.var.actor, { kind: query.kind, includeRead, before, limit: query.limit }));
  });

  // What an owner sets up: computers, agents, channels (admin.ts).
  app.get("/api/pairings/:code", async (c) => c.json(await findPairing(db, c.var.actor, c.req.param("code"))));
  app.post("/api/pairings/:code/approve", beforeParsing(requireOwner), async (c) => {
    const { name } = valid(parseWith(approvePairingBodySchema, await jsonBody(c.req)));
    return c.json(await db.transaction((tx) => approvePairing(tx, c.var.actor, { code: c.req.param("code"), name })));
  });
  // An admin agent reads them too, to name the runner in what it asks an owner to approve (tasks/waitingAction.ts).
  app.get("/api/runners", async (c) => c.json(await listRunners(db, c.var.actor, liveness)));
  app.patch("/api/runners/:id", beforeParsing(requireOwner), async (c) => {
    const { name, task_slots: taskSlots } = valid(parseWith(updateRunnerBodySchema, await jsonBody(c.req)));
    const runnerId = c.req.param("id").toLowerCase();
    if (!isUuid(runnerId)) throw new RunnerNotFoundError("No such computer.");
    const updated = await updateRunner(db, c.var.actor, runnerId, { name, taskSlots }, liveness);
    onRunnerChanged?.();
    return c.json(updated);
  });
  // An owner pauses a computer, or lifts any pause of it, such as one an upgrade that died left behind (runs/runnerPause.ts).
  app.post("/api/runners/:id/pause", beforeParsing(requireOwner), async (c) => {
    const { reason } = valid(parseWith(runnerPauseBodySchema, await jsonBody(c.req)));
    return pauseAnswer(c, await pauseAsOwner(runnerPauses, c.var.actor, c.req.param("id"), reason));
  });
  app.delete("/api/runners/:id/pause", async (c) => {
    return resumeAnswer(c, await resumeAsOwner(runnerPauses, c.var.actor, c.req.param("id")));
  });
  // How much of its account's limits each runtime on a computer has used, and spending a Codex limit reset (runs/runtimeUsage.ts).
  app.get("/api/runners/:id/runtime-usage/:runtime", async (c) => {
    const { refresh } = valid(parseWith(runtimeUsageQuerySchema, c.req.query()));
    if (runtimeUsage === undefined) throw new RunnerUnavailableError("This server reads no runtime usage.");
    return c.json(await runtimeUsage.read(c.var.actor, c.req.param("id"), c.req.param("runtime"), { refresh: refresh === "true" }));
  });
  app.post("/api/runners/:id/runtime-usage/:runtime/limit-reset", async (c) => {
    const body = valid(parseWith(limitResetBodySchema, await jsonBody(c.req)));
    if (runtimeUsage === undefined) throw new RunnerUnavailableError("This server spends no limit resets.");
    return c.json(await runtimeUsage.redeem(c.var.actor, c.req.param("id"), c.req.param("runtime"), body));
  });
  app.get("/api/agents", async (c) => c.json(await listManagedAgents(db, c.var.actor)));
  app.post("/api/agents", beforeParsing(requireOwner), async (c) => {
    const body = valid(parseWith(createAgentBodySchema, await jsonBody(c.req)));
    const agent = await db.transaction((tx) => createAgent(tx, c.var.actor, body));
    return c.json({ agent }, 201);
  });
  app.patch("/api/agents/:handle", beforeParsing(requireOwner), async (c) => {
    const { model, effort, runner, role } = valid(parseWith(updateAgentBodySchema, await jsonBody(c.req)));
    const handle = c.req.param("handle");
    const moved = await db.transaction(async (tx) => {
      // The move first: it locks the agent's Runs before the agent, and changing the model locks the agent.
      const done = runner === undefined ? undefined : await moveAgent(tx, c.var.actor, { handle, runner });
      if (model !== undefined || effort !== undefined) await setAgentModel(tx, c.var.actor, { handle, model, effort });
      if (role !== undefined) await setAgentRole(tx, c.var.actor, { handle, role });
      return done;
    });
    for (const run of moved?.ended ?? []) onRunEnded?.(run);
    return c.json(await listManagedAgents(db, c.var.actor));
  });
  app.post("/api/channels", beforeParsing(requireOwnerOrAdminAgent), async (c) => {
    const body = valid(parseWith(createChannelBodySchema, await jsonBody(c.req)));
    const { event, ...channel } = await db.transaction((tx) => createChannel(tx, c.var.actor, { ...body, members: body.members ?? [] }));
    if (event !== undefined) onMessageSent?.(event);
    return c.json({ channel } satisfies CreateChannelResponse, 201);
  });
  app.patch("/api/channels/:name", beforeParsing(requireOwnerOrAdminAgent), async (c) => {
    const { name } = valid(parseWith(renameChannelBodySchema, await jsonBody(c.req)));
    const { event, ...channel } = await db.transaction((tx) => renameChannel(tx, c.var.actor, { channel: c.req.param("name"), name }));
    onMessageSent?.(event);
    onChannelRenamed?.(event.conversation_id);
    return c.json({ channel } satisfies RenameChannelResponse);
  });
  // Not for owners alone: whoever is in a channel may see who else is.
  app.get("/api/channels/:name/members", async (c) => c.json(await channelMembers(db, c.var.actor, c.req.param("name"))));
  app.post("/api/channels/:name/members", beforeParsing(requireOwnerOrAdminAgent), async (c) => {
    const { handles } = valid(parseWith(addChannelMembersBodySchema, await jsonBody(c.req)));
    let addedIds: readonly string[] = [];
    const { event, channel, added, alreadyIn } = await db.transaction((tx) => {
      addedIds = [];
      return addToChannel(tx, c.var.actor, {
        channel: c.req.param("name"),
        handles,
        onAddedIds: (ids) => {
          addedIds = ids;
        },
      });
    });
    if (event !== undefined) onMessageSent?.(event);
    for (const actorId of addedIds) {
      onChannelsChanged?.(actorId);
      onDocChanged?.(actorId);
    }
    const { members } = await channelMembers(db, c.var.actor, channel);
    return c.json({ channel: `#${channel}`, added, already_in: alreadyIn, members } satisfies ChannelMembershipResponse);
  });
  app.delete("/api/channels/:name/members/:handle", async (c) => {
    let removedId: string | undefined;
    const { event, channel, removed, callerSees } = await db.transaction((tx) => {
      removedId = undefined;
      return removeFromChannel(tx, c.var.actor, {
        channel: c.req.param("name"),
        handle: c.req.param("handle"),
        onRemovedId: (id) => {
          removedId = id;
        },
      });
    });
    onMessageSent?.(event);
    if (removedId !== undefined) {
      onChannelsChanged?.(removedId);
      onDocChanged?.(removedId);
    }
    // Who took itself out of a private channel no longer sees who is in it: the removal stands all the same.
    const members = callerSees ? (await channelMembers(db, c.var.actor, channel)).members : null;
    return c.json({ channel: `#${channel}`, removed, members } satisfies ChannelMembershipResponse);
  });
  app.post("/api/channels/:id/archive", beforeParsing(requireOwner), async (c) => {
    const { channel, endedRuns, event } = await db.transaction((tx) => archiveChannel(tx, c.var.actor, c.req.param("id"), now()));
    for (const run of endedRuns) onRunEnded?.(run);
    if (event !== undefined) {
      onMessageSent?.(event);
      onChannelArchivedChanged?.(channel.id);
    }
    return c.json({ channel } satisfies ArchiveChannelResponse);
  });
  app.post("/api/channels/:id/unarchive", beforeParsing(requireOwner), async (c) => {
    const body = valid(parseWith(unarchiveChannelBodySchema, await optionalJsonBody(c.req)));
    const { channel, event } = await db.transaction((tx) => unarchiveChannel(tx, c.var.actor, c.req.param("id"), body));
    if (event !== undefined) {
      onMessageSent?.(event);
      onChannelArchivedChanged?.(channel.id);
    }
    return c.json({ channel } satisfies UnarchiveChannelResponse);
  });
  app.get("/api/channels", async (c) => {
    const query = valid(parseWith(channelsQuerySchema, c.req.query()));
    return c.json(await listChannels(db, c.var.actor, { archived: query.archived }));
  });
  app.post("/api/channels/:name/guide", beforeParsing(requireOwnerOrAdminAgent), async (c) => {
    const { doc } = valid(parseWith(setChannelGuideBodySchema, await jsonBody(c.req)));
    const { event, ...guide } = await db.transaction((tx) => setChannelGuide(tx, c.var.actor, { channel: c.req.param("name"), doc }));
    if (event !== undefined) onMessageSent?.(event);
    return c.json(guide satisfies ChannelGuideResponse);
  });
  app.get("/api/runs", async (c) => {
    return c.json(
      await listLiveRuns(db, c.var.actor, {
        localOnly: c.req.query("local") === "true",
        runActivity,
        waitingWakes,
        ...(isRunnerOnline === undefined ? {} : { isRunnerOnline }),
        ...(runnerPauses === undefined ? {} : { isRunnerHeld: (runnerId: string) => !runnerPauses.acceptsWork(runnerId) }),
      }),
    );
  });

  app.get("/api/background", async (c) => c.json(background === undefined ? { processes: [] } : await background.list(c.var.actor)));

  app.post("/api/background/:id/stop", async (c) => {
    if (background === undefined) throw new BackgroundNotFoundError(c.req.param("id"));
    const stopped = await background.stop(c.var.actor, c.req.param("id"));
    return c.json({ stopping: true, process: stopped });
  });

  app.get("/api/runs/:id/logs", async (c) => {
    const { after } = valid(parseWith(runLogsQuerySchema, c.req.query()));
    if (runLogs === undefined) throw new RunnerUnavailableError("This server reads no transcripts.");
    return c.json(await runLogs.read(c.var.actor, c.req.param("id"), after));
  });

  // A question to a Run's agent, answered from a copy of its conversation (runs/sideQuestions.ts).
  app.post("/api/runs/:id/side-questions", async (c) => {
    const { question } = valid(parseWith(sideQuestionBodySchema, await jsonBody(c.req)));
    if (sideQuestions === undefined) throw new SideQuestionUnavailableError("This server asks no side questions.");
    return c.json(await sideQuestions.ask(c.var.actor, c.req.param("id"), question), 202);
  });

  app.get("/api/side-questions/:id", async (c) => {
    const { wait } = valid(parseWith(sideQuestionQuerySchema, c.req.query()));
    if (sideQuestions === undefined) throw new SideQuestionNotFoundError(c.req.param("id"));
    return c.json(await sideQuestions.read(c.var.actor, c.req.param("id"), wait ?? 0));
  });

  app.post("/api/runs/:id/stop", async (c) => {
    const ended = await db.transaction((tx) => stopRunAsked(tx, c.var.actor, c.req.param("id")));
    onRunEnded?.(ended);
    return c.json({ stopped: true, run_id: ended.id });
  });

  // What messages led to: whom they woke, what waits and why, what Runs did (runs/wakeTraces.ts). For owners.
  app.get("/api/debug/messages/:id/trace", async (c) => {
    const id = c.req.param("id");
    const trace = await traceOfMessage(db, c.var.actor, id);
    if (trace === undefined) return c.json(errorBody("NOT_FOUND", `No message ${id} was found.`), 404);
    const response: MessageTraceResponse = trace;
    return c.json(response);
  });

  app.get("/api/debug/traces", beforeParsing(requireOwner), async (c) => {
    const query = valid(parseWith(wakeTracesQuerySchema, c.req.query()));
    const before = query.before === undefined ? undefined : parseTraceCursor(query.before);
    if (query.before !== undefined && before === undefined) throw new InvalidRequestError("`before` is not a cursor this server gave.");
    const response: WakeTracesResponse = await listTraces(db, c.var.actor, {
      agentHandle: query.agent,
      conversationId: query.conversation_id,
      runId: query.run_id,
      before,
      limit: query.limit ?? 100,
    });
    return c.json(response);
  });

  // `pier debug report`: what the server knows of the agent asking, as far as everyone may see it (runs/debugReport.ts).
  app.post(DEBUG_REPORT_PATH, async (c) => {
    const body = valid(parseWith(debugReportBodySchema, await jsonBody(c.req)));
    const response: ServerDebugReport = await debugReport(db, c.var.actor, body, now());
    return c.json(response);
  });

  // An agent's own wake at a later time (wakes/wakes.ts).
  app.get("/api/wakes", async (c) => {
    const { conversation } = valid(parseWith(listWakesQuerySchema, c.req.query()));
    const response: WakesResponse = { wakes: await listWakes(db, c.var.actor, { conversation }) };
    return c.json(response);
  });

  app.post("/api/wakes", async (c) => {
    const body = valid(parseWith(setWakeBodySchema, await jsonBody(c.req)));
    const set = await db.transaction((tx) => setWake(tx, c.var.actor, body, wakeLimits, now()));
    if (set.event !== undefined) onMessageSent?.(set.event);
    const response: WakeResponse = { wake: set.wake, others: set.others };
    return c.json(response, 201);
  });

  app.post("/api/wakes/:number/cancel", async (c) => {
    const number = /^\d{1,15}$/.test(c.req.param("number")) ? Number(c.req.param("number")) : 0;
    const canceled = await db.transaction((tx) => cancelWake(tx, c.var.actor, number, now()));
    if (canceled.event !== undefined) onMessageSent?.(canceled.event);
    const response: WakeResponse = { wake: canceled.wake };
    return c.json(response);
  });

  app.get("/api/search", async (c) => c.json(await search(db, c.var.actor, valid(parseWith(searchQuerySchema, c.req.query())))));

  const tellReceipts = (changes: ReceiptChanges): void => {
    for (const conversationId of changes) onReceiptsChanged?.(conversationId);
  };

  app.on(...apiV1.listMessages.route, async (c) => {
    const query = valid(parseWith(apiV1.listMessages.query, c.req.query()));
    const changes: ReceiptChanges = new Set();
    const page = await db.transaction((tx) => readMessages(tx, c.var.actor, c.req.param("target"), query, changes));
    tellReceipts(changes);
    return c.json(page);
  });

  app.get("/api/conversations/:target/receipts", async (c) => {
    const query = valid(parseWith(receiptsQuerySchema, c.req.query()));
    return c.json(await readReceipts(db, c.var.actor, c.req.param("target"), query));
  });

  // Anyone for themselves, an owner for any agent, an admin agent for another in a channel: setWatching decides.
  app.post("/api/conversations/:target/watch", async (c) => {
    const { handle, on } = valid(parseWith(watchBodySchema, await jsonBody(c.req)));
    const { event, ...watch } = await db.transaction((tx) => setWatching(tx, c.var.actor, { target: c.req.param("target"), handle, on }));
    if (event !== undefined) onMessageSent?.(event);
    return c.json(watch satisfies WatchResponse);
  });
  app.post("/api/conversations/:target/pin", async (c) => {
    const { pinned } = valid(parseWith(pinChannelBodySchema, await jsonBody(c.req)));
    const { kind, response } = await db.transaction((tx) =>
      setConversationPinned(tx, c.var.actor, c.req.param("target"), pinned),
    );
    if (kind === "doc") {
      onDocChanged?.(c.var.actor.id);
      onInboxChanged?.(c.var.actor.id);
    } else if (kind === "dm") {
      onActorsChanged?.(c.var.actor.id);
      onInboxChanged?.(c.var.actor.id);
    } else {
      onChannelsChanged?.(c.var.actor.id);
    }
    return c.json(response);
  });
  app.get("/api/conversations/:target/threads", async (c) => c.json(await listThreads(db, c.var.actor, c.req.param("target"))));

  app.on(...apiV1.markRead.route, async (c) => {
    const body = valid(parseWith(apiV1.markRead.body, await jsonBody(c.req)));
    const changes: ReceiptChanges = new Set();
    const read = await db.transaction((tx) => markRead(tx, c.var.actor, c.req.param("target"), body.up_to_seq, changes));
    tellReceipts(changes);
    onInboxChanged?.(c.var.actor.id);
    return c.json(read);
  });

  app.post("/api/inbox/read", async (c) => {
    const body = valid(parseWith(markAllReadBodySchema, await jsonBody(c.req)));
    const changes: ReceiptChanges = new Set();
    const read = await markAllRead(db, c.var.actor, body.kind, { changes });
    tellReceipts(changes);
    if (read.marked > 0) onInboxChanged?.(c.var.actor.id);
    return c.json(read);
  });

  app.on(...apiV1.sendMessage.route, async (c) => {
    const body = valid(parseWith(apiV1.sendMessage.body, await jsonBody(c.req)));
    const seen = parseSeenCursor(c.req.header(SEEN_UP_TO_SEQ_HEADER), c.req.header(SEEN_MESSAGE_IDS_HEADER));

    const { joinEvent, ...result } = await db.transaction(async (tx) => {
      const sent = await sendMessage(tx, c.var.actor, c.req.param("target"), body, seen);
      // A message sent again was answered for the first time it was sent.
      return sent.replayed ? sent : { ...sent, ...(await notWokenBy(tx, [sent.message.id])) };
    });
    if (!result.replayed) onMessageSent?.(result.message);
    // Those the message put in the channel, recorded there: in another conversation when it was sent in a thread.
    if (joinEvent !== undefined) onMessageSent?.(joinEvent);
    return c.json(result, result.replayed ? 200 : 201);
  });

  app.get("/api/tasks", async (c) => {
    const query = valid(parseWith(listTasksQuerySchema, c.req.query()));
    return c.json(await listTasks(db, c.var.actor, query, { runActivity, waitingWakes, release }));
  });

  app.post("/api/tasks", async (c) => {
    const body = valid(parseWith(createTaskBodySchema, await jsonBody(c.req)));
    const { change, notWoken } = await db.transaction(async (tx) => {
      const made = await createTask(tx, c.var.actor, body);
      return { change: made, notWoken: await notWokenBy(tx, made.wakingEventIds ?? []) };
    });
    onTaskChanged?.(change);
    // Its brief is a message like any other: those it names hear of it.
    if (change.said !== undefined) onMessageSent?.(change.said);
    // So is what it said where it came from.
    if (change.projection !== undefined) onMessageSent?.(change.projection);
    const response: TaskResponse = { task: withTaskRelease(change.task, release), ...notWoken };
    return c.json(response, 201);
  });

  app.get("/api/tasks/:ref", async (c) => {
    const response: TaskResponse = { task: await getTask(db, c.var.actor.id, c.req.param("ref"), { runActivity, waitingWakes, release }) };
    return c.json(response);
  });

  app.patch("/api/tasks/:ref", async (c) => {
    const body = valid(parseWith(updateTaskBodySchema, await jsonBody(c.req)));
    // A Task is done once its work is merged: its open pull requests are read first, outside the transaction.
    const prs = body.status === "done" ? await checkPrsBeforeDone(db, taskPrs, c.var.actor, c.req.param("ref"), body.result) : undefined;
    const { change, notWoken } = await db.transaction(async (tx) => {
      const made = await updateTask(tx, c.var.actor, c.req.param("ref"), body, { prs });
      return { change: made, notWoken: await notWokenBy(tx, made.wakingEventIds ?? []) };
    });
    onTaskChanged?.(change);
    // What the Task reported where it came from is a message like any other.
    if (change.projection !== undefined) onMessageSent?.(change.projection);
    const response: TaskResponse = { task: withTaskRelease(change.task, release), ...notWoken };
    return c.json(response);
  });

  app.post("/api/tasks/:ref/reopen", async (c) => {
    const { note } = valid(parseWith(reopenTaskBodySchema, await jsonBody(c.req)));
    const { change, notWoken } = await db.transaction(async (tx) => {
      const made = await updateTask(tx, c.var.actor, c.req.param("ref"), { status: "todo" }, { reopening: note });
      return { change: made, notWoken: await notWokenBy(tx, [...(made.wakingEventIds ?? []), made.said?.id]) };
    });
    onTaskChanged?.(change);
    if (change.said !== undefined) onMessageSent?.(change.said);
    const response: TaskResponse = { task: withTaskRelease(change.task, release), ...notWoken };
    return c.json(response);
  });

  for (const [path, decision] of [["approve", "approved"], ["decline", "declined"]] as const) {
    app.post(`/api/tasks/:ref/${path}`, async (c) => {
      const body = valid(parseWith(taskDecisionBodySchema, await jsonBody(c.req)));
      const decide = () =>
        db.transaction((tx) => decideTask(tx, c.var.actor, c.req.param("ref"), decision, body, { pausesRunners: runnerPauses !== undefined }));
      // Approving an admin agent's request to pause a runner or lift its pause changes it in the orchestrator's queue,
      // in the decision's transaction: the daemon hears once both have committed (tasks/waitingAction.ts).
      const changesPause = decision === "approved" && runnerPauses !== undefined && (await asksToChangePause(db, body.waiting_event_id));
      const change = changesPause
        ? await runnerPauses.changePauseInOrder(async () => {
            const decided = await decide();
            return { value: decided, pause: decided.carriedOut?.done === true ? decided.carriedOut.pause : undefined };
          })
        : await decide();
      if (change.carriedOut?.done === true) for (const run of change.carriedOut.endedRuns) onRunEnded?.(run);
      onTaskChanged?.(change);
      const response: TaskResponse = { task: withTaskRelease(change.task, release) };
      return c.json(response);
    });
  }

  app.post("/api/tasks/:ref/answer", async (c) => {
    const body = valid(parseWith(taskAnswerBodySchema, await jsonBody(c.req)));
    const seen = parseSeenCursor(c.req.header(SEEN_UP_TO_SEQ_HEADER), c.req.header(SEEN_MESSAGE_IDS_HEADER));
    const { change, notWoken } = await db.transaction(async (tx) => {
      const made = await answerTask(tx, c.var.actor, c.req.param("ref"), body, seen);
      return { change: made, notWoken: await notWokenBy(tx, made.wakingEventIds ?? []) };
    });
    onTaskChanged?.(change);
    const response: TaskResponse = { task: withTaskRelease(change.task, release), ...notWoken };
    return c.json(response);
  });

  app.put("/api/tasks/:ref/workspaces", async (c) => {
    const body = valid(parseWith(recordTaskWorkspaceBodySchema, await jsonBody(c.req)));
    const task = await db.transaction((tx) => recordWorkspace(tx, c.var.actor, c.req.param("ref"), body));
    onTaskChanged?.({ task, unblockedWorkroomIds: [] });
    const response: TaskResponse = { task: withTaskRelease(task, release) };
    return c.json(response);
  });

  app.get("/api/docs", async (c) => {
    const query = valid(parseWith(listDocsQuerySchema, c.req.query()));
    const homeId = query.home === undefined ? undefined : await findListedHome(db, c.var.actor.id, query.home, "Docs");
    const response: DocsResponse = { docs: await listDocs(db, c.var.actor, MAX_DOCS_LISTED, homeId) };
    return c.json(response);
  });

  app.post("/api/docs", async (c) => {
    const body = valid(parseWith(createDocBodySchema, await jsonBody(c.req)));
    const change = await db.transaction((tx) => createDoc(tx, c.var.actor, body));
    onMessageSent?.(change.event);
    onDocChanged?.();
    const response: DocResponse = { doc: change.doc };
    return c.json(response, 201);
  });

  app.get("/api/docs/:ref", async (c) => c.json(await getDocContent(db, c.var.actor.id, c.req.param("ref"))));

  app.post("/api/docs/:ref/edits", async (c) => {
    const body = valid(parseWith(editDocBodySchema, await jsonBody(c.req)));
    const edit = await db.transaction((tx) => editDoc(tx, c.var.actor, c.req.param("ref"), body));
    onMessageSent?.(edit.event);
    onDocChanged?.();
    const response: EditDocResponse = { doc: edit.doc, applied: edit.applied, refused: edit.refused };
    return c.json(response);
  });

  app.put("/api/docs/:ref/content", async (c) => {
    const body = valid(parseWith(submitDocBodySchema, await jsonBody(c.req)));
    const { submission, notWoken } = await db.transaction(async (tx) => {
      const submitted = await submitDoc(tx, c.var.actor, c.req.param("ref"), body);
      return { submission: submitted, notWoken: await notWokenBy(tx, [submitted.review?.id]) };
    });
    if (submission.event !== undefined) onMessageSent?.(submission.event);
    if (submission.review !== undefined) onMessageSent?.(submission.review);
    if (submission.changed || submission.published.length > 0) onDocChanged?.();
    const response: SubmitDocResponse = {
      doc: submission.doc,
      changed: submission.changed,
      merged: submission.merged,
      kept: submission.kept,
      published: submission.published,
      ...notWoken,
    };
    return c.json(response);
  });

  app.patch("/api/docs/:ref", async (c) => {
    const body = valid(parseWith(updateDocBodySchema, await jsonBody(c.req)));
    const change = await db.transaction((tx) => updateDoc(tx, c.var.actor, c.req.param("ref"), body));
    if (change.event !== undefined) onMessageSent?.(change.event);
    onDocChanged?.();
    const response: DocResponse = { doc: change.doc };
    return c.json(response);
  });

  app.get("/api/docs/:ref/comments", async (c) => {
    const query = valid(parseWith(listDocCommentsQuerySchema, c.req.query()));
    const rawSeenVersion = c.req.header(SEEN_DOC_VERSION_HEADER);
    const seenVersion =
      rawSeenVersion !== undefined && /^[1-9]\d{0,14}$/.test(rawSeenVersion) ? Number(rawSeenVersion) : undefined;
    const rawSeenStatus = c.req.header(SEEN_DOC_STATUS_HEADER);
    const seenStatus =
      rawSeenStatus !== undefined && (DOC_STATUSES as readonly string[]).includes(rawSeenStatus)
        ? (rawSeenStatus as DocStatus)
        : undefined;
    let readAdvanced = false;
    const response: DocCommentsResponse = await db.transaction((tx) => {
      readAdvanced = false;
      return listComments(tx, c.var.actor, c.req.param("ref"), {
        peek: query.peek === "true",
        seenVersion,
        seenStatus,
        onReadAdvanced: () => {
          readAdvanced = true;
        },
      });
    });
    if (readAdvanced && c.var.actor.kind === "human") onInboxChanged?.(c.var.actor.id);
    return c.json(response);
  });

  app.post("/api/docs/:ref/read", async (c) => {
    const body = valid(parseWith(markDocReadBodySchema, await jsonBody(c.req)));
    const response: MarkDocReadResponse = await db.transaction((tx) =>
      markDocRead(tx, c.var.actor, c.req.param("ref"), body),
    );
    if (response.advanced) onInboxChanged?.(c.var.actor.id);
    return c.json(response);
  });

  app.post("/api/docs/:ref/comments", async (c) => {
    const body = valid(parseWith(createDocCommentBodySchema, await jsonBody(c.req)));
    const { made, notWoken } = await db.transaction(async (tx) => {
      const commented = await createComment(tx, c.var.actor, c.req.param("ref"), body);
      return { made: commented, notWoken: await notWokenBy(tx, [commented.message?.id]) };
    });
    if (made.message !== undefined) onMessageSent?.(made.message);
    onDocChanged?.();
    const [comment] = made.comments;
    if (comment === undefined) throw new Error("A comment was made and not returned");
    const response: DocCommentResponse = { comment, ...notWoken };
    return c.json(response, 201);
  });

  app.post("/api/docs/:ref/review", async (c) => {
    const { review, notWoken } = await db.transaction(async (tx) => {
      const published = await publishReview(tx, c.var.actor, c.req.param("ref"));
      return { review: published, notWoken: await notWokenBy(tx, [published.message?.id]) };
    });
    if (review.message !== undefined) onMessageSent?.(review.message);
    onDocChanged?.();
    const response: PublishDocReviewResponse = { comments: review.comments, ...notWoken };
    return c.json(response);
  });

  app.patch("/api/docs/:ref/comments/:number", async (c) => {
    const number = Number(c.req.param("number"));
    if (!Number.isSafeInteger(number) || number < 1) throw new InvalidRequestError("Name a comment by its number.");
    const body = valid(parseWith(updateDocCommentBodySchema, await jsonBody(c.req)));
    const changed = await db.transaction((tx) => updateComment(tx, c.var.actor, c.req.param("ref"), number, body));
    if (changed.message !== undefined) onMessageSent?.(changed.message);
    onDocChanged?.();
    const response: DocCommentResponse = { comment: changed.comment };
    return c.json(response);
  });

  // Doc public preview workflow: persisted drafts, server preflight, owner approval, and revocation (T-68).
  app.get("/api/docs/:ref/publication", async (c) => {
    const response: DocPublicationStateResponse = await getDocPublicationState(
      db,
      c.var.actor,
      c.req.param("ref"),
      publicPreviewOptions,
    );
    return c.json(response);
  });

  app.put("/api/docs/:ref/publication/draft", async (c) => {
    const body = valid(parseWith(saveDocPublicationDraftBodySchema, await jsonBody(c.req)));
    const state = await db.transaction((tx) =>
      saveDocPublicationDraft(tx, c.var.actor, c.req.param("ref"), body, publicPreviewOptions),
    );
    onDocChanged?.();
    return c.json(state);
  });

  app.delete("/api/docs/:ref/publication/draft", async (c) => {
    const discarded = await db.transaction((tx) => discardDocPublicationDraft(tx, c.var.actor, c.req.param("ref")));
    onDocChanged?.();
    const state = await getDocPublicationState(db, c.var.actor, discarded.docId, publicPreviewOptions);
    return c.json(state);
  });

  app.post("/api/docs/:ref/publication/publish", beforeParsing(requireOwnerWebSession), async (c) => {
    const body = valid(parseWith(publishDocBodySchema, await jsonBody(c.req)));
    const published = await db.transaction((tx) =>
      publishDocPreview(tx, c.var.actor, c.req.param("ref"), body, publicPreviewOptions),
    );
    onMessageSent?.(published.event);
    onDocChanged?.();
    return c.json(published.state, published.createdNewLink ? 201 : 200);
  });

  app.post("/api/docs/:ref/publication/revoke", async (c) => {
    // Commit revocation, nonce rotation, and audit event first; refresh panel state outside the
    // transaction so a draft preflight or read failure can never roll back a revocation.
    const revoked = await db.transaction((tx) => revokeDocPublicLink(tx, c.var.actor, c.req.param("ref")));
    if (revoked.event !== undefined) onMessageSent?.(revoked.event);
    onDocChanged?.();
    const state = await getDocPublicationState(db, c.var.actor, revoked.docId, publicPreviewOptions);
    return c.json(state);
  });

  const attachmentFiles = attachmentStore ?? (attachmentsRoot === undefined ? undefined : diskStore(attachmentsRoot));
  if (attachmentFiles !== undefined) serveAttachments(app, { db, store: attachmentFiles });
  if (memoryRoot !== undefined) serveMemoryRepositories(app, { db, root: memoryRoot });
  if (webRoot !== undefined) serveWebPage(app, webRoot);

  app.notFound((c) => c.json(errorBody("NOT_FOUND", `No route for ${c.req.method} ${c.req.path}.`), 404));

  app.onError((error, c) => {
    if (error instanceof ApiError) {
      return c.json({ ...errorBody(error.code, error.message), ...error.details }, error.status);
    }
    if (isPublicationSensitivePath(c.req.path)) {
      console.error(
        formatSafePublicationErrorLog(
          c.req.method,
          c.req.path,
          error,
          c.req.header("x-request-id") ?? c.req.header("fly-request-id"),
        ),
      );
    } else {
      console.error(`${c.req.method} ${redactPathForLog(c.req.path)} failed:`, error);
    }
    if (isPublicPreviewPath(c.req.path)) return publicPreviewErrorResponse(c.req.method);
    return c.json(errorBody("INTERNAL", "The server failed to handle the request."), 500);
  });

  return app;
}

function errorBody(code: ApiErrorCode, message: string): ApiErrorResponse {
  return { error: { code, message } };
}

/** A pairing's request is a few short strings. Anyone may send one, so it is read no further. */
const MAX_PAIRING_BODY_BYTES = 4 * 1024;

/** The manual's topics, read on the first request: a deployment never changes them. */
let manualTopics: readonly ManualTopic[] | undefined;
const manual = (): readonly ManualTopic[] => (manualTopics ??= loadManual());

const markdown = (c: Context<Env>, text: string): Response => c.body(text, 200, { "content-type": "text/markdown; charset=utf-8" });

/** Preserve the authorization response before reading or validating a request body or query. */
const beforeParsing = (check: (actor: Actor) => void): MiddlewareHandler<Env> => async (c, next) => {
  check(c.var.actor);
  await next();
};

function jsonBody(request: { json(): Promise<unknown> }): Promise<unknown> {
  return request.json().catch(() => {
    throw new InvalidRequestError("The request body is not valid JSON.");
  });
}

async function optionalJsonBody(request: { text(): Promise<string> }): Promise<unknown> {
  const raw = (await request.text()).trim();
  if (raw === "") return {};
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw new InvalidRequestError("The request body is not valid JSON.");
  }
}

function valid<T>(parsed: { ok: true; value: T } | { ok: false; message: string }): T {
  if (!parsed.ok) throw new InvalidRequestError(parsed.message);
  return parsed.value;
}

/** Reads the freshness cursor headers. Neither header present means the sender states no cursor. */
function parseSeenCursor(upToSeq: string | undefined, messageIds: string | undefined): SeenCursor | undefined {
  if (upToSeq === undefined && messageIds === undefined) return undefined;
  if (upToSeq === undefined || !/^\d{1,15}$/.test(upToSeq)) {
    throw new InvalidRequestError(`${SEEN_UP_TO_SEQ_HEADER} must be a non-negative integer.`);
  }

  const ids = messageIds === undefined || messageIds.trim() === "" ? [] : messageIds.split(",").map((id) => id.trim());
  if (ids.length > MAX_SEEN_MESSAGE_IDS || !ids.every(isUuid)) {
    throw new InvalidRequestError(
      `${SEEN_MESSAGE_IDS_HEADER} must be at most ${MAX_SEEN_MESSAGE_IDS} comma-separated message ids.`,
    );
  }
  return { upToSeq: Number(upToSeq), messageIds: ids };
}
