/** The Pier HTTP API as the page uses it. Paths are relative: the page is served from the API's own origin. */

import {
  ATTACHMENTS_PATH,
  RUNNER_PACKAGE_PATH,
  type RunnerPackageMetadata,
  SESSION_KEY_HEADER,
  type AttachmentResponse,
  type TwoFactorEnableBody,
  type TwoFactorRecoveryCodesResponse,
  type TwoFactorSetupResponse,
  type ActorsResponse,
  type AgentDetailsResponse,
  type AgentMcpResponse,
  type McpGrantsResponse,
  type RevokeMcpGrantBody,
  type RevokeMcpGrantResponse,
  type AgentUsageResponse,
  type ConversationContextResponse,
  type ConversationPeersResponse,
  type ConversationUsageResponse,
  type ConversationUsageSummaryResponse,
  type WorkspaceUsagePeriod,
  type WorkspaceUsageResponse,
  type AgentMemoryCommitResponse,
  type AgentMemoryFileResponse,
  type AgentMemoryLogResponse,
  type AgentMemoryResponse,
  agentMemoryPath,
  type ApprovePairingResponse,
  type ArchiveChannelResponse,
  type ChannelGuideResponse,
  type RenameChannelResponse,
  type UnarchiveChannelBody,
  type UnarchiveChannelResponse,
  type ArchiveAgentResponse,
  type ChannelMembersResponse,
  type ChannelMembershipResponse,
  type CreateAgentBody,
  type CreateChannelBody,
  type ManagedAgentsResponse,
  type PairingResponse,
  type RunnerPauseBody,
  type RunnerPauseResponse,
  type RunnerResponse,
  type RunnerResumeResponse,
  type RunnersResponse,
  type SideQuestionDto,
  type LimitResetBody,
  type RuntimeAccountsResponse,
  type LimitResetResponse,
  type RuntimeUsageResponse,
  type SavedIdsResponse,
  type SavedListResponse,
  type SavedRef,
  type UnsaveResponse,
  type SetLaterBody,
  type LaterResponse,
  type UpdateAgentBody,
  type UpdateRunnerBody,
  type BackgroundOutputResponse,
  type BackgroundProcessesResponse,
  type ApiErrorCode,
  type ApiErrorResponse,
  type ChangelogResponse,
  type ChannelsResponse,
  type CreateDocBody,
  type CreateDocCommentBody,
  type CreateTaskBody,
  type DiscoveryResponse,
  type DocCommentChangeResponse,
  type DocCommentResponse,
  type DocCommentsResponse,
  type DocContentResponse,
  type DocPublicationStateResponse,
  type DocResponse,
  type DocListStatus,
  type DocsResponse,
  type DocStatus,
  type MarkDocReadBody,
  type MarkDocReadResponse,
  SEEN_DOC_STATUS_HEADER,
  SEEN_DOC_VERSION_HEADER,
  type PublishDocBody,
  type PublishDocReviewResponse,
  type SaveDocPublicationDraftBody,
  type SubmitDocBody,
  type TaskAnswerBody,
  type TaskDecisionBody,
  type RequestDecisionBody,
  type RequestDecisionResponse,
  type TaskWaitingActionReviewResponse,
  type SubmitDocResponse,
  type InboxReadKind,
  type InboxResponse,
  type PushOutcomes, type PushSettings, type PushRegistration,
  type LoginBody,
  type LoginResponse,
  type MarkAllReadResponse,
  type MarkReadResponse,
  type MeResponse,
  type MessageTraceResponse,
  type PinChannelBody,
  type PinChannelResponse,
  type SidebarOrderBody,
  type SidebarOrderResponse,
  type ReadMessagesResponse,
  type ReceiptsResponse,
  type RunLogsResponse,
  type RunsResponse,
  type SendMessageBody,
  type SendMessageResponse,
  type LinksResponse,
  type TaskFlowResponse,
  type CollabResponse,
  type TaskDayResponse,
  type DayRecordsResponse,
  type TaskTrendsResponse,
  type CollabItemsResponse,
  type TaskResponse,
  type TasksResponse,
  type ThreadsResponse,
  type UpdateMeBody,
  type UpdateTaskBody,
  type UsagePeriod,
  type WakeResponse,
  type WakesResponse,
  type WakeTracesResponse,
  type WatchBody,
  type WatchResponse,
  LINKS_PATH,
  outcomeTasksQuery,
  REFS_PATH,
  type RefsResponse,
  type SearchResponse,
} from "@pier/shared/protocol";

import { clearPushResume, forgetPushBinding, loadPushResume, withPushTransition } from "../pwa/pushSettings.ts";
import { updateBadge } from "../pwa/pushBinding.ts";
import { clearSessionKey, loadSessionKey, saveSessionActor, saveSessionKey } from "../session.ts";
import { holdingSignIn, signedInAgainSince } from "./signInLock.ts";
import { uploadFile, type UploadOptions } from "./upload.ts";

/** A request the server refused, or could not be asked. */
export class ApiError extends Error {
  override readonly name = "ApiError";
  /** 0 when the server could not be reached. */
  readonly status: number;
  readonly code: ApiErrorCode;
  /** The whole answer, for refusals that carry more than a message, such as a Doc's conflicts. */
  readonly body: unknown;

  constructor(status: number, code: ApiErrorCode, message: string, body?: unknown) {
    super(message);
    this.status = status;
    this.code = code;
    this.body = body;
  }
}

export const isUnauthenticatedError = (error: unknown): boolean =>
  error instanceof ApiError && (error.code === "UNAUTHENTICATED" || error.status === 401);

/**
 * Which page of a conversation to read. With neither bound, the newest messages.
 * The page never moves its user's read cursor by fetching: it says what was read with `markRead`.
 */
/** How `GET /api/refs` lists: one row per place, or only one place's references. */
export interface RefsView {
  readonly group?: "place" | undefined;
  readonly place?: string | undefined;
}

export interface PageQuery {
  readonly after?: number;
  readonly before?: number;
  readonly limit: number;
}

export interface DebugTracesQuery {
  readonly agent?: string | undefined;
  readonly conversationId?: string | undefined;
  readonly runId?: string | undefined;
  readonly before?: string | undefined;
  readonly limit?: number | undefined;
}

export interface ActivityQuery {
  readonly before?: string | undefined;
  readonly limit?: number | undefined;
}

export interface Api {
  /** The server's API versions and, when built from a release manifest, its version, commit and build time. */
  version(): Promise<DiscoveryResponse>;
  /** Recent user-visible changes through the running deployment, newest pull requests first. */
  changelog(options?: { readonly since?: string | undefined; readonly audience?: "agent" | undefined }): Promise<ChangelogResponse>;
  me(): Promise<MeResponse>;
  /** Updates the signed-in person's own self-service profile fields (such as `avatar_seed`). */
  updateMe(body: UpdateMeBody): Promise<MeResponse>;
  /** Two-factor sign-in (only from the page's own sign-in): a new secret to scan, nothing stored yet. */
  twoFactorSetup(): Promise<TwoFactorSetupResponse>;
  /** Turns it on with that secret, a code from it, and the password or token; signs out the person's other browsers. */
  twoFactorEnable(body: TwoFactorEnableBody): Promise<TwoFactorRecoveryCodesResponse>;
  /** Ten new recovery codes in place of the old ones, after a code. */
  twoFactorRecoveryCodes(code: string): Promise<TwoFactorRecoveryCodesResponse>;
  /** Turns it off, after a code. */
  twoFactorDisable(code: string): Promise<unknown>;
  /** With a target, only those who can see that conversation. */
  actors(target?: string): Promise<ActorsResponse>;
  /** What runs an agent, what it has spent, and its latest Runs. */
  agent(handle: string): Promise<AgentDetailsResponse>;
  /** What an agent's Runs spent by Task, by conversation, Run by Run and turn by turn, with list-price cost estimates. */
  agentUsage(handle: string, options?: { readonly period?: UsagePeriod; readonly group?: string | null }): Promise<AgentUsageResponse>;
  /** Which MCP tools an agent's Runs of the last 30 days called, read from their machines. The owner and admin agents. */
  agentMcp(handle: string): Promise<AgentMcpResponse>;
  /** The grants to call remote MCP servers that hold: every agent's for the owner (T-602). */
  mcpGrants(): Promise<McpGrantsResponse>;
  revokeMcpGrant(body: RevokeMcpGrantBody): Promise<RevokeMcpGrantResponse>;
  /** What the Runs started for a conversation spent, by every agent: the header badge's summary. */
  conversationUsageSummary(conversationId: string): Promise<ConversationUsageSummaryResponse>;
  /** The same, with how each Run began and what led to it. */
  conversationUsage(conversationId: string): Promise<ConversationUsageResponse>;
  /** What the newest Runs' transcripts record, by part, read from their machines. The owner and admin agents. */
  conversationContext(conversationId: string): Promise<ConversationContextResponse>;
  /** The conversation against others of its kind and size over the last 30 days. */
  conversationPeers(conversationId: string): Promise<ConversationPeersResponse>;
  /** Daily token consumption across the workspace by model, agent, runtime, and computer. Owners only. */
  workspaceUsage(options?: { readonly period?: WorkspaceUsagePeriod; readonly tz?: string; readonly ending?: string }): Promise<WorkspaceUsageResponse>;
  /** An agent's memory: the files `main` holds. For the agent and the workspace's owner. */
  agentMemory(handle: string): Promise<AgentMemoryResponse>;
  agentMemoryFile(handle: string, rev: string, path: string): Promise<AgentMemoryFileResponse>;
  /** The commits up to `rev`, newest first. */
  agentMemoryLog(handle: string, rev: string): Promise<AgentMemoryLogResponse>;
  agentMemoryCommit(handle: string, sha: string): Promise<AgentMemoryCommitResponse>;
  channels(options?: { readonly archived?: "include" | undefined }): Promise<ChannelsResponse>;
  // An owner's settings (protocol/manage.ts).
  runners(usage?: "cached"): Promise<RunnersResponse>;
  updateRunner(runnerId: string, body: UpdateRunnerBody): Promise<RunnerResponse>;
  runnerPackage(): Promise<RunnerPackageMetadata | null>;
  downloadRunnerPackage(target: RunnerPackageMetadata): Promise<Blob>;
  /** Pauses new work on the computer while turns already in flight finish. */
  pauseRunner(runnerId: string, body?: RunnerPauseBody): Promise<RunnerPauseResponse>;
  /** Lifts whatever pause holds the computer, such as one a daemon's upgrade left behind. */
  resumeRunner(runnerId: string): Promise<RunnerResumeResponse>;
  /** A runtime's account usage on a computer; `refresh` reads it again unless the last read is very recent. */
  runtimeUsage(runnerId: string, runtime: string, refresh: boolean): Promise<RuntimeUsageResponse>;
  spendLimitReset(runnerId: string, runtime: string, body: LimitResetBody): Promise<LimitResetResponse>;
  runtimeAccounts(runnerId: string, runtime: string): Promise<RuntimeAccountsResponse>;
  switchRuntimeAccount(runnerId: string, runtime: string, account: string): Promise<RuntimeAccountsResponse>;
  pairing(code: string): Promise<PairingResponse>;
  approvePairing(code: string, name: string): Promise<ApprovePairingResponse>;
  managedAgents(): Promise<ManagedAgentsResponse>;
  createAgent(body: CreateAgentBody): Promise<unknown>;
  updateAgent(handle: string, body: UpdateAgentBody): Promise<ManagedAgentsResponse>;
  /** Archives an agent: nothing wakes it and nobody can give it a Task. Owners only. */
  archiveAgent(handle: string): Promise<ArchiveAgentResponse>;
  /** Unarchives an agent, with all it had. Owners only. */
  unarchiveAgent(handle: string): Promise<ArchiveAgentResponse>;
  createChannel(body: CreateChannelBody): Promise<unknown>;
  /** Renames a channel. Owners only. Its old name still names it while it is open. */
  renameChannel(name: string, to: string): Promise<RenameChannelResponse>;
  /** Archives a channel by immutable id. Owners only. */
  archiveChannel(id: string): Promise<ArchiveChannelResponse>;
  /** Restores an archived channel by immutable id, optionally under a new name. Owners only. */
  unarchiveChannel(id: string, body?: UnarchiveChannelBody): Promise<UnarchiveChannelResponse>;
  channelMembers(name: string): Promise<ChannelMembersResponse>;
  addChannelMembers(name: string, handles: readonly string[]): Promise<ChannelMembershipResponse>;
  removeChannelMember(name: string, handle: string): Promise<ChannelMembershipResponse>;
  /** Binds a Doc, such as `D-2`, to the channel as its guide; null unbinds it. Owners only. */
  setChannelGuide(name: string, doc: string | null): Promise<ChannelGuideResponse>;
  /** Sets whether a joined agent watches `target` (`#channel` or `#channel:seq`). */
  setConversationWatching(target: string, body: WatchBody): Promise<WatchResponse>;
  /** Pins or unpins a visible channel in the caller's own sidebar (`target` may be immutable `conversation.id` or `#name`). */
  setChannelPinned(target: string, body: PinChannelBody): Promise<PinChannelResponse>;
  /** Puts one of the caller's sidebar sections in this order (`PUT /api/sidebar/order`). */
  setSidebarOrder(body: SidebarOrderBody): Promise<SidebarOrderResponse>;
  inbox(): Promise<InboxResponse>;
  /** All visible unread Docs for the caller (`GET /api/inbox?kind=doc`), independent of non-Doc inbox volume. */
  inboxDocs(): Promise<InboxResponse>;
  /** All visible threads with unread replies for the caller (`GET /api/inbox?kind=thread`), however much else is unread. */
  inboxThreads(): Promise<InboxResponse>;
  /** All visible threads, Tasks and Docs the caller participates in, newest activity first. */
  activity(query?: ActivityQuery): Promise<InboxResponse>;
  pushSettings(installation: string): Promise<PushSettings>;
  savePushSubscription(installation: string, body: PushRegistration): Promise<unknown>;
  removePushSubscription(installation: string): Promise<unknown>;
  /** How the caller's pushes ended lately, on all their devices (`GET /api/push/outcomes`). */
  pushOutcomes(): Promise<PushOutcomes>;
  runs(): Promise<RunsResponse>;
  /** Stops a Run at once. */
  stopRun(runId: string): Promise<unknown>;
  /** The newest entries of a Run's transcript, read from the machine it runs on. */
  runLogs(runId: string): Promise<RunLogsResponse>;
  /** Puts a question to a Run's agent, answered from a copy of its conversation. Paid from its machine's account. */
  askSideQuestion(runId: string, question: string): Promise<SideQuestionDto>;
  /** How the caller's side question stands, the server waiting up to `waitSeconds` (at most 25) while it is pending. */
  sideQuestion(id: string, waitSeconds: number): Promise<SideQuestionDto>;
  /** Agents' own wakes still to come (`pier wake`): across all visible conversations, or narrowed to `target`. */
  wakes(target?: string): Promise<WakesResponse>;
  /** Calls one off: the agent does not come back at that time. */
  cancelWake(number: number): Promise<WakeResponse>;
  /** Agents' background processes on the machines the caller manages. */
  background(): Promise<BackgroundProcessesResponse>;
  /** Asks the process's machine to stop it and everything it started. */
  stopBackground(id: string): Promise<unknown>;
  /** The last `lines` lines a background process wrote, read from its machine. */
  backgroundOutput(id: string, lines: number): Promise<BackgroundOutputResponse>;
  messages(target: string, page: PageQuery): Promise<ReadMessagesResponse>;
  /** Sending again with the same key stores nothing new, so a send whose answer was lost can be repeated. */
  send(target: string, content: string, idempotencyKey: string): Promise<SendMessageResponse>;
  markRead(target: string, upToSeq: number): Promise<MarkReadResponse>;
  /** Marks all visible, followed conversations of `kind` (`task` or `doc`) read up to a server snapshot. */
  markAllRead(kind: InboxReadKind): Promise<MarkAllReadResponse>;
  /** The threads under a channel's messages, with how many replies each has. */
  threads(target: string): Promise<ThreadsResponse>;
  /** Only the threads under messages `seqs` (at most 50), each with its last replies as one line each. Marks nothing read. */
  threadPreviews(target: string, seqs: readonly number[]): Promise<ThreadsResponse>;
  /** What refers to a Task, a Doc or a message (`T-42`, `#general:12:3`), newest first, from `offset` on. Marks nothing read. */
  /** What refers to `ref`: each reference, one place's (`place`), or one row per place (`group`). */
  refs(ref: string, offset: number, limit: number, view?: RefsView): Promise<RefsResponse>;
  /** Messages and Docs that hold every word of `q`, the best match first or (`newest`) the newest first. Marks nothing read. */
  search(q: string, sort?: "relevance" | "newest"): Promise<SearchResponse>;
  /** The caller's saved messages, the newest first, a page at a time (T-410). Marks nothing read. */
  saved(before?: string): Promise<SavedListResponse>;
  /** Every message the caller saved and can still see, with each save's id. */
  savedIds(): Promise<SavedIdsResponse>;
  saveMessage(messageId: string): Promise<SavedRef>;
  /** Removes a save by its own id, even once its message is gone or out of sight. */
  unsaveMessage(savedId: string): Promise<UnsaveResponse>;
  /** Puts off what waits on the caller in a conversation, as they saw it (T-687, `later.ts`). */
  setLater(conversationId: string, body: SetLaterBody): Promise<LaterResponse>;
  /** Brings what the caller put off back to "Waiting on you" now; nothing rings. */
  bringBack(conversationId: string): Promise<LaterResponse>;
  /** The receipts of the conversation's messages from `fromSeq` to `toSeq`. */
  receipts(target: string, fromSeq: number, toSeq: number): Promise<ReceiptsResponse>;
  /** Tasks the caller may see, newest first: those not closed, or those done and canceled. */
  tasks(which: "open" | "closed", limit: number): Promise<TasksResponse>;
  /** Every Task the caller may see that came from any of `messageIds`, open or closed. */
  tasksByOrigin(messageIds: readonly string[]): Promise<TasksResponse>;
  /** Every Task the caller may see among `refs` (`T-12`), open or closed. */
  tasksByRefs(refs: readonly string[]): Promise<TasksResponse>;
  /** The Tasks that wait for the caller's answer or approval, however old. */
  tasksWaitingOnMe(): Promise<TasksResponse>;
  /** Every Task the caller may see labelled `outcome=<doc>` (T-593), open or closed or only `done`, read page by page. */
  tasksOfOutcome(doc: string, status?: "all" | "done"): Promise<TasksResponse>;
  /** Visible `done` Tasks with at least one merged pull request not listed in this server build, however old. */
  tasksUndeployed(): Promise<TasksResponse>;
  /** The Tasks a Doc's `pier-view` block selects: `query` is the block's (`parseTaskView`), one page of them. */
  taskView(query: string): Promise<TasksResponse>;
  task(ref: string): Promise<TaskResponse>;
  /** How the Task went: who had its next move, from when to when (T-250). */
  taskFlow(ref: string): Promise<TaskFlowResponse>;
  /** The work around a Task or a thread (`T-42`, `<conversation id>:12`), read from what Pier records (T-591). */
  links(center: string): Promise<LinksResponse>;
  /** Visible work and formal requests over seven calendar days ending on the selected date. */
  taskTrends(day: string, tz: string): Promise<TaskTrendsResponse>;
  /** What the day from `since` to `until` did to the Tasks the caller sees (T-422). */
  taskDay(span: { readonly since: string; readonly until: string }): Promise<TaskDayResponse>;
  /** The Docs a day changed and the owners' decisions in it (T-558). */
  dayRecords(span: { readonly since: string; readonly until: string }): Promise<DayRecordsResponse>;
  collab(since: string): Promise<CollabResponse>;
  /** Each time `from` reached `to`, over the span `collab` answered for. */
  collabItems(span: { readonly since: string; readonly until: string; readonly from: string; readonly to: string }): Promise<CollabItemsResponse>;
  createTask(body: CreateTaskBody): Promise<TaskResponse>;
  updateTask(ref: string, body: UpdateTaskBody): Promise<TaskResponse>;
  /** Answers what the Task asks the caller; it goes back to work. */
  answerTask(ref: string, body: TaskAnswerBody): Promise<TaskResponse>;
  /** Approves, or declines, what the Task waits for; either way it goes back to work. */
  decideTask(ref: string, verb: "approve" | "decline", body: TaskDecisionBody): Promise<TaskResponse>;
  /** For the owner: approves, or declines, a request asked in a message (T-1027); the decision is said under it. */
  decideRequest(messageId: string, verb: "approve" | "decline", body: RequestDecisionBody): Promise<RequestDecisionResponse>;
  /** For the owner: what the request a Task waits for holds, such as the Docs a request to publish names. */
  taskWaitingAction(ref: string): Promise<TaskWaitingActionReviewResponse>;
  /**
   * Visible Docs, newest 200 plus older pinned or unread ones; narrowed first, when given, to a folder and
   * those under it, a Home (by conversation id) and `active` or `archived`.
   */
  docs(query?: DocsQuery): Promise<DocsResponse>;
  /** Moves a Doc to a folder (null: none), or archives (`true`) or unarchives (`false`) it. */
  updateDoc(ref: string, body: { readonly folder: string | null } | { readonly archived: boolean }): Promise<DocResponse>;
  doc(ref: string): Promise<DocContentResponse>;
  createDoc(body: CreateDocBody): Promise<DocResponse>;
  /** Writes the whole Doc over `base_version`; refusals carry their details in `ApiError.body`. */
  submitDoc(ref: string, body: SubmitDocBody): Promise<SubmitDocResponse>;
  setDocStatus(ref: string, status: "settled" | "working"): Promise<DocResponse>;
  docComments(
    ref: string,
    options?: {
      readonly peek?: boolean | undefined;
      readonly seenVersion?: number | undefined;
      readonly seenStatus?: DocStatus | undefined;
    },
  ): Promise<DocCommentsResponse>;
  docCommentChange(ref: string, number: number): Promise<DocCommentChangeResponse>;
  markDocRead(ref: string, body: MarkDocReadBody): Promise<MarkDocReadResponse>;
  comment(ref: string, body: CreateDocCommentBody): Promise<DocCommentResponse>;
  publishReview(ref: string): Promise<PublishDocReviewResponse>;
  resolveComment(ref: string, number: number, resolved: boolean): Promise<DocCommentResponse>;
  /** Public preview draft, preflight findings, exact visitor HTML preview, and active link status. */
  docPublication(ref: string): Promise<DocPublicationStateResponse>;
  saveDocPublicationDraft(ref: string, body: SaveDocPublicationDraftBody): Promise<DocPublicationStateResponse>;
  discardDocPublicationDraft(ref: string): Promise<DocPublicationStateResponse>;
  publishDocPreview(ref: string, body: PublishDocBody): Promise<DocPublicationStateResponse>;
  revokeDocPublicLink(ref: string): Promise<DocPublicationStateResponse>;
  /** What a message led to: waits and why, Runs started and given it, and the turns that followed. Owners only. */
  messageTrace(messageId: string): Promise<MessageTraceResponse>;
  /** The latest wake trace records, newest first, filtered and paged by `next_before`. Owners only. */
  debugTraces(query?: DebugTracesQuery): Promise<WakeTracesResponse>;
  /** Uploads a file to the conversation `to` names, such as `#general` or `D-12`. */
  attach(to: string, file: File, upload?: UploadOptions): Promise<AttachmentResponse>;
  /** An attachment's bytes, by its path `/api/attachments/<id>/<name>`. */
  attachment(path: string): Promise<Blob>;
}

export interface DocsQuery {
  readonly folder?: string | undefined;
  /** A Home's conversation id. */
  readonly home?: string | undefined;
  readonly status?: DocListStatus | undefined;
}

export interface ApiOptions {
  readonly fetch?: typeof fetch;
  /** The server no longer accepts the token. */
  readonly onUnauthenticated?: () => void;
  /** Who the page's sign-in is: a request refused under a key since renewed for this same person is asked again. */
  readonly actorId?: string | undefined;
}

const TASK_STATUS_QUERY = { open: "backlog,todo,in_progress,waiting", closed: "done,canceled" } as const;

const membersPath = (channel: string): string => `/api/channels/${encodeURIComponent(channel)}/members`;

const docPath = (ref: string): string => `/api/docs/${encodeURIComponent(ref)}`;

const conversationPath = (target: string, what: "messages" | "read" | "threads" | "receipts" | "watch" | "pin"): string =>
  `/api/conversations/${encodeURIComponent(target)}/${what}`;

/** With a token, requests carry it; without one, the page's half of its sign-in, with the browser sending the cookie. */
export function createApi(token: string | undefined, options: ApiOptions = {}): Api {
  const request = options.fetch ?? ((input, init) => fetch(input, init));
  const credential = (key: string | undefined): Record<string, string> => {
    if (token !== undefined) return { authorization: `Bearer ${token}` };
    return key === undefined ? {} : { [SESSION_KEY_HEADER]: key };
  };

  /** The server's answer when it is a success; otherwise what it said, as an ApiError. */
  const ask = async (
    method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE",
    path: string,
    body?: { type: string; content: BodyInit; upload?: UploadOptions | undefined },
    extraHeaders?: Record<string, string>,
    retried = false,
  ): Promise<Response> => {
    const sentKey = token === undefined ? loadSessionKey() : undefined;
    let response: Response;
    try {
      const headers = { ...credential(sentKey), ...(body === undefined ? {} : { "content-type": body.type }), ...extraHeaders };
      response = body?.upload !== undefined && body.content instanceof File
        ? await uploadFile(path, headers, body.content, body.upload)
        : await request(path, { method, headers, ...(body === undefined ? {} : { body: body.content }) });
    } catch {
      throw new ApiError(0, "SERVER_UNREACHABLE", "The Pier server cannot be reached.");
    }
    if (response.ok) return response;
    const failure = (await response.json().catch(() => undefined)) as Partial<ApiErrorResponse> | undefined;
    const error = new ApiError(
      response.status,
      failure?.error?.code ?? "INTERNAL",
      failure?.error?.message ?? `The server answered with HTTP ${response.status}.`,
      failure,
    );
    if (error.code === "UNAUTHENTICATED") {
      // Sent with the key of a sign-in this page renewed meanwhile, in this tab or another, while the browser
      // already sent the new cookie: the server ran nothing. Once the renewal stored its key, the request is asked
      // again under it, but only when it is still the same person's, instead of signing the new sign-in out.
      if (!retried && token === undefined && (await signedInAgainSince(sentKey, options.actorId))) {
        return ask(method, path, body, extraHeaders, true);
      }
      options.onUnauthenticated?.();
    }
    throw error;
  };
  const call = async <T>(
    method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE",
    path: string,
    body?: unknown,
    extraHeaders?: Record<string, string>,
  ): Promise<T> => {
    const response = await ask(
      method,
      path,
      body === undefined ? undefined : { type: "application/json", content: JSON.stringify(body) },
      extraHeaders,
    );
    return (await response.json()) as T;
  };

  // A page of recent Tasks (including backlog) must not displace older work still in flight.
  const taskPages = async (query: URLSearchParams): Promise<TasksResponse> => {
    const tasks: TasksResponse["tasks"][number][] = [];
    for (let i = 0; i < 25; i++) {
      const page = await call<TasksResponse>("GET", `/api/tasks?${query.toString()}`);
      const last = page.tasks.at(-1);
      if (last !== undefined && last.ref === query.get("before")) break;
      tasks.push(...page.tasks);
      if (!page.truncated || last === undefined) return { ...page, tasks };
      query.set("before", last.ref);
    }
    return { tasks, truncated: true };
  };

  return {
    version: () => call("GET", "/api/version"),
    changelog(filter = {}) {
      const query = new URLSearchParams();
      if (filter.since !== undefined && filter.since !== "") query.set("since", filter.since);
      if (filter.audience !== undefined) query.set("audience", filter.audience);
      const search = query.toString();
      return call("GET", search === "" ? "/api/changelog" : `/api/changelog?${search}`);
    },
    me: () => call("GET", "/api/me"),
    updateMe: (body) => call("PATCH", "/api/me", body),
    twoFactorSetup: () => call("POST", "/api/me/two-factor/setup", {}),
    twoFactorEnable: (body) => call("POST", "/api/me/two-factor/enable", body),
    twoFactorRecoveryCodes: (code) => call("POST", "/api/me/two-factor/recovery-codes", { code }),
    twoFactorDisable: (code) => call("POST", "/api/me/two-factor/disable", { code }),
    // Archived agents too: the page names them in what they wrote, and leaves them out where one picks someone.
    actors: (target) => call("GET", target === undefined ? "/api/actors?archived=include" : `/api/actors?target=${encodeURIComponent(target)}`),
    agent: (handle) => call("GET", `/api/agents/${encodeURIComponent(handle)}`),
    agentUsage(handle, filter) {
      const query = new URLSearchParams();
      if (filter?.period !== undefined) query.set("period", filter.period);
      if (filter?.group !== undefined && filter.group !== null && filter.group !== "") query.set("group", filter.group);
      const suffix = query.size === 0 ? "" : `?${query.toString()}`;
      return call("GET", `/api/agents/${encodeURIComponent(handle)}/usage${suffix}`);
    },
    agentMcp: (handle) => call("GET", `/api/agents/${encodeURIComponent(handle)}/mcp`),
    mcpGrants: () => call("GET", "/api/mcp/grants"),
    revokeMcpGrant: (body) => call("POST", "/api/mcp/grants/revoke", body),
    conversationUsageSummary: (id) => call("GET", `/api/conversations/${encodeURIComponent(id)}/usage/summary`),
    conversationUsage: (id) => call("GET", `/api/conversations/${encodeURIComponent(id)}/usage`),
    conversationContext: (id) => call("GET", `/api/conversations/${encodeURIComponent(id)}/usage/context`),
    conversationPeers: (id) => call("GET", `/api/conversations/${encodeURIComponent(id)}/usage/peers`),
    workspaceUsage(filter) {
      const query = new URLSearchParams();
      if (filter?.period !== undefined) query.set("period", filter.period);
      if (filter?.ending !== undefined) query.set("ending", filter.ending);
      if (filter?.tz !== undefined && filter.tz !== "") query.set("tz", filter.tz);
      const suffix = query.size === 0 ? "" : `?${query.toString()}`;
      return call("GET", `/api/usage${suffix}`);
    },
    agentMemory: (handle) => call("GET", agentMemoryPath(handle)),
    agentMemoryFile: (handle, rev, path) => call("GET", `${agentMemoryPath(handle)}/file?${new URLSearchParams({ rev, path }).toString()}`),
    agentMemoryLog: (handle, rev) => call("GET", `${agentMemoryPath(handle)}/log?${new URLSearchParams({ rev }).toString()}`),
    agentMemoryCommit: (handle, sha) => call("GET", `${agentMemoryPath(handle)}/commits/${encodeURIComponent(sha)}`),
    channels: (query) => call("GET", query?.archived === "include" ? "/api/channels?archived=include" : "/api/channels"),
    runners: (usage) => call("GET", usage === "cached" ? "/api/runners?usage=cached" : "/api/runners"),
    updateRunner: (runnerId, body) => call("PATCH", `/api/runners/${encodeURIComponent(runnerId)}`, body),
    async runnerPackage() {
      try {
        return await call<RunnerPackageMetadata>("GET", RUNNER_PACKAGE_PATH);
      } catch (error) {
        if (error instanceof ApiError && error.status === 404 && (error.body as { error?: unknown } | undefined)?.error === "no_package") return null;
        throw error;
      }
    },
    async downloadRunnerPackage(target) {
      // Credentials go only to the digest-addressed route on this origin.
      if (!/^[0-9a-f]{64}$/.test(target.sha256) || target.url !== `${RUNNER_PACKAGE_PATH}/${target.sha256}.tgz`) {
        throw new Error("The server returned an invalid package URL.");
      }
      const blob = await (await ask("GET", target.url)).blob();
      const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", await blob.arrayBuffer()));
      if (Array.from(digest, (n) => n.toString(16).padStart(2, "0")).join("") !== target.sha256) throw new Error("The package checksum does not match.");
      return blob;
    },
    pauseRunner: (runnerId, body = {}) => call("POST", `/api/runners/${encodeURIComponent(runnerId)}/pause`, body),
    resumeRunner: (runnerId) => call("DELETE", `/api/runners/${encodeURIComponent(runnerId)}/pause`),
    runtimeUsage: (runnerId, runtime, refresh) =>
      call("GET", `/api/runners/${encodeURIComponent(runnerId)}/runtime-usage/${encodeURIComponent(runtime)}${refresh ? "?refresh=true" : ""}`),
    spendLimitReset: (runnerId, runtime, body) =>
      call("POST", `/api/runners/${encodeURIComponent(runnerId)}/runtime-usage/${encodeURIComponent(runtime)}/limit-reset`, body),
    runtimeAccounts: (runnerId, runtime) => call("GET", `/api/runners/${encodeURIComponent(runnerId)}/runtime-accounts/${encodeURIComponent(runtime)}`),
    switchRuntimeAccount: (runnerId, runtime, account) =>
      call("POST", `/api/runners/${encodeURIComponent(runnerId)}/runtime-accounts/${encodeURIComponent(runtime)}/switch`, { account }),
    pairing: (code) => call("GET", `/api/pairings/${encodeURIComponent(code)}`),
    approvePairing: (code, name) => call("POST", `/api/pairings/${encodeURIComponent(code)}/approve`, { name }),
    managedAgents: () => call("GET", "/api/agents"),
    createAgent: (body) => call("POST", "/api/agents", body),
    updateAgent: (handle, body) => call("PATCH", `/api/agents/${encodeURIComponent(handle)}`, body),
    archiveAgent: (handle) => call("POST", `/api/agents/${encodeURIComponent(handle)}/archive`, {}),
    unarchiveAgent: (handle) => call("POST", `/api/agents/${encodeURIComponent(handle)}/unarchive`, {}),
    createChannel: (body) => call("POST", "/api/channels", body),
    renameChannel: (name, to) => call("PATCH", `/api/channels/${encodeURIComponent(name)}`, { name: to }),
    archiveChannel: (id) => call("POST", `/api/channels/${encodeURIComponent(id)}/archive`, {}),
    unarchiveChannel: (id, body) => call("POST", `/api/channels/${encodeURIComponent(id)}/unarchive`, body ?? {}),
    channelMembers: (name) => call("GET", membersPath(name)),
    addChannelMembers: (name, handles) => call("POST", membersPath(name), { handles }),
    removeChannelMember: (name, handle) => call("DELETE", `${membersPath(name)}/${encodeURIComponent(handle)}`),
    setChannelGuide: (name, doc) => call("POST", `/api/channels/${encodeURIComponent(name)}/guide`, { doc }),
    setConversationWatching: (target, body) => call("POST", conversationPath(target, "watch"), body),
    setChannelPinned: (target, body) => call("POST", conversationPath(target, "pin"), body),
    setSidebarOrder: (body) => call("PUT", "/api/sidebar/order", body),
    inbox: () => call("GET", "/api/inbox"),
    inboxDocs: () => call("GET", "/api/inbox?kind=doc"),
    inboxThreads: () => call("GET", "/api/inbox?kind=thread"),
    activity(query = {}) {
      const params = new URLSearchParams({ include_read: "true" });
      if (query.before !== undefined) params.set("before", query.before);
      if (query.limit !== undefined) params.set("limit", String(query.limit));
      return call("GET", `/api/inbox?${params.toString()}`);
    },
    pushSettings: id => call("GET", `/api/push/installations/${encodeURIComponent(id)}`),
    savePushSubscription: (id, body) => call("PUT", `/api/push/installations/${encodeURIComponent(id)}`, body),
    removePushSubscription: id => call("DELETE", `/api/push/installations/${encodeURIComponent(id)}`),
    pushOutcomes: () => call("GET", "/api/push/outcomes"),
    runs: () => call("GET", "/api/runs"),
    stopRun: (runId) => call("POST", `/api/runs/${encodeURIComponent(runId)}/stop`, {}),
    runLogs: (runId) => call("GET", `/api/runs/${encodeURIComponent(runId)}/logs`),
    askSideQuestion: (runId, question) => call("POST", `/api/runs/${encodeURIComponent(runId)}/side-questions`, { question }),
    sideQuestion: (id, waitSeconds) => call("GET", `/api/side-questions/${encodeURIComponent(id)}?wait=${waitSeconds}`),
    wakes: (target) =>
      call(
        "GET",
        target === undefined ? "/api/wakes" : `/api/wakes?${new URLSearchParams({ conversation: target }).toString()}`,
      ),
    cancelWake: (number) => call("POST", `/api/wakes/${number}/cancel`, {}),
    background: () => call("GET", "/api/background"),
    stopBackground: (id) => call("POST", `/api/background/${encodeURIComponent(id)}/stop`, {}),
    backgroundOutput: (id, lines) => call("GET", `/api/background/${encodeURIComponent(id)}/output?lines=${lines}`),
    messages(target, page) {
      const query = new URLSearchParams({ peek: "true", limit: String(page.limit) });
      if (page.after !== undefined) query.set("after", String(page.after));
      if (page.before !== undefined) query.set("before", String(page.before));
      return call("GET", `${conversationPath(target, "messages")}?${query.toString()}`);
    },
    send(target, content, idempotencyKey) {
      const body: SendMessageBody = { content, idempotency_key: idempotencyKey };
      return call("POST", conversationPath(target, "messages"), body);
    },
    markRead: (target, upToSeq) => call("POST", conversationPath(target, "read"), { up_to_seq: upToSeq }),
    markAllRead: (kind) => call("POST", "/api/inbox/read", { kind }),
    threads: (target) => call("GET", conversationPath(target, "threads")),
    threadPreviews: (target, seqs) => call("GET", `${conversationPath(target, "threads")}?previews=${seqs.join(",")}`),
    refs: (ref, offset, limit, view = {}) =>
      call(
        "GET",
        `${REFS_PATH}?${new URLSearchParams({
          ref,
          offset: String(offset),
          limit: String(limit),
          ...(view.group === undefined ? {} : { group: view.group }),
          ...(view.place === undefined ? {} : { place: view.place }),
        }).toString()}`,
      ),
    search: (q, sort = "relevance") =>
      call("GET", `/api/search?${new URLSearchParams({ q, ...(sort === "relevance" ? {} : { sort }) }).toString()}`),
    saved: (before) => call("GET", before === undefined ? "/api/saved" : `/api/saved?${new URLSearchParams({ before }).toString()}`),
    savedIds: () => call("GET", "/api/saved/ids"),
    saveMessage: (messageId) => call("POST", "/api/saved", { message_id: messageId }),
    unsaveMessage: (savedId) => call("DELETE", `/api/saved/${encodeURIComponent(savedId)}`),
    setLater: (conversationId, body) => call("PUT", `/api/inbox/later/${encodeURIComponent(conversationId)}`, body),
    bringBack: (conversationId) => call("DELETE", `/api/inbox/later/${encodeURIComponent(conversationId)}`),
    receipts: (target, fromSeq, toSeq) =>
      call("GET", `${conversationPath(target, "receipts")}?${new URLSearchParams({ from_seq: String(fromSeq), to_seq: String(toSeq) }).toString()}`),
    tasks(which, limit) {
      const query = new URLSearchParams({ status: TASK_STATUS_QUERY[which], limit: String(limit) });
      return which === "open" ? taskPages(query) : call("GET", `/api/tasks?${query.toString()}`);
    },
    async tasksByOrigin(messageIds) {
      if (messageIds.length === 0) return { tasks: [], truncated: false };
      return taskPages(new URLSearchParams({ status: "all", origin_message_id: messageIds.join(","), limit: "200" }));
    },
    tasksByRefs: (refs) =>
      refs.length === 0
        ? Promise.resolve({ tasks: [], truncated: false })
        : call("GET", `/api/tasks?${new URLSearchParams({ status: "all", ref: refs.join(","), limit: "200" }).toString()}`),
    tasksWaitingOnMe: () => taskPages(new URLSearchParams({ waiting_for: "me", limit: "200" })),
    tasksOfOutcome(doc, status = "all") {
      const query = outcomeTasksQuery(doc);
      query.set("status", status);
      return taskPages(query);
    },
    tasksUndeployed: () => call("GET", "/api/tasks?status=done&undeployed=true&limit=200"),
    taskView: (query) => call("GET", `/api/tasks?${query}`),
    task: (ref) => call("GET", `/api/tasks/${encodeURIComponent(ref)}`),
    taskFlow: (ref) => call("GET", `/api/tasks/${encodeURIComponent(ref)}/flow`),
    links: (center) => call("GET", `${LINKS_PATH}?${new URLSearchParams({ center }).toString()}`),
    taskTrends: (day, tz) => call("GET", `/api/tasks/day/trends?${new URLSearchParams({ day, tz })}`),
    taskDay: (span) => call("GET", `/api/tasks/day?${new URLSearchParams(span).toString()}`),
    dayRecords: (span) => call("GET", `/api/day?${new URLSearchParams(span).toString()}`),
    collab: (since) => call("GET", `/api/collab?${new URLSearchParams({ since }).toString()}`),
    collabItems: (span) => call("GET", `/api/collab/items?${new URLSearchParams(span).toString()}`),
    createTask: (body) => call("POST", "/api/tasks", body),
    updateTask: (ref, body) => call("PATCH", `/api/tasks/${encodeURIComponent(ref)}`, body),
    answerTask: (ref, body) => call("POST", `/api/tasks/${encodeURIComponent(ref)}/answer`, body),
    decideTask: (ref, verb, body) => call("POST", `/api/tasks/${encodeURIComponent(ref)}/${verb}`, body),
    decideRequest: (messageId, verb, body) => call("POST", `/api/messages/${encodeURIComponent(messageId)}/${verb}`, body),
    taskWaitingAction: (ref) => call("GET", `/api/tasks/${encodeURIComponent(ref)}/waiting-action`),
    docs(query) {
      const params = new URLSearchParams();
      if (query?.folder !== undefined) params.set("folder", query.folder);
      if (query?.home !== undefined) params.set("home", query.home);
      if (query?.status !== undefined) params.set("status", query.status);
      const search = params.toString();
      return call("GET", search === "" ? "/api/docs" : `/api/docs?${search}`);
    },
    updateDoc: (ref, body) => call("PATCH", docPath(ref), body),
    doc: (ref) => call("GET", docPath(ref)),
    createDoc: (body) => call("POST", "/api/docs", body),
    submitDoc: (ref, body) => call("PUT", `${docPath(ref)}/content`, body),
    setDocStatus: (ref, status) => call("PATCH", docPath(ref), { status }),
    docComments(ref, query) {
      if (query?.peek === true) return call("GET", `${docPath(ref)}/comments?peek=true`);
      const headers =
        query?.seenVersion === undefined
          ? undefined
          : {
              [SEEN_DOC_VERSION_HEADER]: String(query.seenVersion),
              ...(query.seenStatus === undefined ? {} : { [SEEN_DOC_STATUS_HEADER]: query.seenStatus }),
            };
      return call("GET", `${docPath(ref)}/comments`, undefined, headers);
    },
    docCommentChange: (ref, number) => call("GET", `${docPath(ref)}/comments/${number}/change`),
    markDocRead: (ref, body) => call("POST", `${docPath(ref)}/read`, body),
    comment: (ref, body) => call("POST", `${docPath(ref)}/comments`, body),
    publishReview: (ref) => call("POST", `${docPath(ref)}/review`, {}),
    resolveComment: (ref, number, resolved) => call("PATCH", `${docPath(ref)}/comments/${number}`, { resolved }),
    docPublication: (ref) => call("GET", `${docPath(ref)}/publication`),
    saveDocPublicationDraft: (ref, body) => call("PUT", `${docPath(ref)}/publication/draft`, body),
    discardDocPublicationDraft: (ref) => call("DELETE", `${docPath(ref)}/publication/draft`),
    publishDocPreview: (ref, body) => call("POST", `${docPath(ref)}/publication/publish`, body),
    revokeDocPublicLink: (ref) => call("POST", `${docPath(ref)}/publication/revoke`, {}),
    messageTrace: (messageId) => call("GET", `/api/debug/messages/${encodeURIComponent(messageId)}/trace`),
    debugTraces(filter = {}) {
      const query = new URLSearchParams();
      if (filter.agent !== undefined && filter.agent !== "") query.set("agent", filter.agent);
      if (filter.conversationId !== undefined && filter.conversationId !== "") query.set("conversation_id", filter.conversationId);
      if (filter.runId !== undefined && filter.runId !== "") query.set("run_id", filter.runId);
      if (filter.before !== undefined && filter.before !== "") query.set("before", filter.before);
      if (filter.limit !== undefined) query.set("limit", String(filter.limit));
      const search = query.toString();
      return call("GET", search === "" ? "/api/debug/traces" : `/api/debug/traces?${search}`);
    },
    async attach(to, file, upload) {
      const query = new URLSearchParams({ to, name: file.name === "" ? "file" : file.name });
      const response = await ask("POST", `${ATTACHMENTS_PATH}?${query.toString()}`, {
        type: file.type || "application/octet-stream", content: file, upload,
      });
      return (await response.json()) as AttachmentResponse;
    },
    attachment: async (path) => (await ask("GET", path)).blob(),
  };
}

/**
 * Signs the page in, by password or by API token: the server sets the cookie, and the page keeps the key.
 * Signing in again while the page's sign-in lasts keeps this installation's notifications on: the old
 * sign-in goes along, and the binding follows only once the server says the subscription moved.
 * Locks, always in this order: notification settings (no tab reconciles the binding meanwhile), then sign-in.
 */
export async function signIn(body: LoginBody, request: typeof fetch = (input, init) => fetch(input, init)): Promise<MeResponse> {
  const answer = await withPushTransition((push) => holdingSignIn(async () => {
    const previousKey = loadSessionKey();
    let response: Response;
    try {
      response = await request("/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json", ...(previousKey === undefined ? {} : { [SESSION_KEY_HEADER]: previousKey }) },
        body: JSON.stringify(push.kept === undefined || previousKey === undefined ? body : { ...body, push_installation: push.kept.installation }),
      });
    } catch {
      throw new ApiError(0, "SERVER_UNREACHABLE", "The Pier server cannot be reached.");
    }
    const answered = (await response.json().catch(() => undefined)) as (LoginResponse & Partial<ApiErrorResponse>) | undefined;
    if (!response.ok || answered === undefined) {
      throw new ApiError(response.status, answered?.error?.code ?? "INTERNAL", answered?.error?.message ?? `The server answered with HTTP ${response.status}.`, answered);
    }
    const keep = answered.push_kept === true && push.kept?.actorId === answered.actor.id;
    await (keep ? push.keep(answered.session_key) : push.forget()).catch(() => undefined);
    saveSessionKey(answered.session_key);
    saveSessionActor(answered.actor);
    return answered;
  }));
  if (loadPushResume()?.actorId !== answer.actor.id) clearPushResume();
  return { actor: answer.actor };
}

/** Ends the page's session on the server, which also drops the cookie. */
export async function signOut(): Promise<void> {
  const key = loadSessionKey();
  clearSessionKey();
  await Promise.allSettled([
    fetch("/auth/logout", { method: "POST", headers: key === undefined ? {} : { [SESSION_KEY_HEADER]: key } }),
    forgetPushBinding(),
    updateBadge(navigator, 0),
  ]);
}
