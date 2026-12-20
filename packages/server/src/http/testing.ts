/** Calls the HTTP API in tests, in process. Not imported by production code. */

import { serve } from "@hono/node-server";
import type { Hono } from "hono";

import {
  RUN_ID_HEADER,
  SEEN_MESSAGE_IDS_HEADER,
  SEEN_UP_TO_SEQ_HEADER,
  SESSION_COOKIE,
  SESSION_KEY_HEADER,
  type ActorsResponse,
  type AgentDetailsResponse,
  type AgentUsageResponse,
  type WorkspaceUsageResponse,
  type ApiErrorResponse,
  type ChannelGuideResponse,
  type ChannelsResponse,
  type DocContentResponse,
  type DocCommentChangeResponse,
  type DocCommentResponse,
  type DocCommentsResponse,
  type DocConflictDetails,
  type DocPublicationStateResponse,
  type LoginResponse,
  type PublishDocReviewResponse,
  type PublicationDraftChangedDetails,
  type PublicationPreflightRefusalDetails,
  type UnreadDocCommentsDetails,
  type DocEditRefusedDetails,
  type DocSettledDetails,
  type OverwritesOthersDetails,
  type SubmitDocResponse,
  type DocResponse,
  type DocsResponse,
  type EditDocResponse,
  type MarkAllReadResponse,
  type MarkDocReadResponse,
  type MarkReadResponse,
  type MeResponse,
  type PinChannelResponse,
  type SidebarOrderResponse,
  type RunsResponse,
  type InboxResponse,
  type UnseenMessagesResponse,
  type ReadMessagesResponse,
  type SendMessageBody,
  type SendMessageResponse,
  type SendPreviewResponse,
  type TaskBlockedResponse,
  type LinksResponse,
  type TaskTrendsResponse,
  type TaskResponse,
  type TaskWaitingActionReviewResponse,
  type ThreadsResponse,
  type TasksResponse,
  type ArchiveChannelResponse,
  type DiscussRequestBody,
  type PanelResponse,
  type TaskReviewRequestBody,
  type WakeResponse,
  type WakesResponse,
  type WatchResponse,
} from "@pier/shared/protocol";

import type { createApp } from "./app.ts";

export interface ApiResult<T> {
  readonly status: number;
  /** The response body. On an error status it is not a `T`; look at `error`. */
  readonly body: T;
  readonly error: ApiErrorResponse["error"] | undefined;
}

/** A send that the Freshness Gate refused also lists what the sender has not seen. */
export type SendResult = ApiResult<
  SendMessageResponse & Partial<Pick<UnseenMessagesResponse, "unseen" | "unseen_truncated" | "seen_up_to_seq">>
>;

/** Whose credentials a call uses: an actor's API token, or a runner token with the Run it speaks for. */
interface Caller {
  readonly token: string;
  readonly runId?: string;
}

/** A browser sign-in returned by `webLogin`. */
export interface WebSessionCaller {
  readonly cookie: string;
  readonly sessionKey: string;
  readonly host?: string;
  readonly origin?: string;
}

export type PublicationCaller = Caller | WebSessionCaller;

const DEFAULT_WEB_HOST = "127.0.0.1:3000";

function authOf(caller: PublicationCaller): { readonly bearer: string | undefined; readonly headers: Record<string, string> } {
  if ("cookie" in caller) {
    const host = caller.host ?? DEFAULT_WEB_HOST;
    return {
      bearer: undefined,
      headers: {
        host,
        origin: caller.origin ?? `http://${host}`,
        cookie: caller.cookie,
        [SESSION_KEY_HEADER]: caller.sessionKey,
      },
    };
  }
  return {
    bearer: caller.token,
    headers: caller.runId === undefined ? {} : { [RUN_ID_HEADER]: caller.runId },
  };
}

const credentials = (caller: PublicationCaller): Record<string, string> => authOf(caller).headers;
const bearerOf = (caller: PublicationCaller): string | undefined => authOf(caller).bearer;

const messagesPath = (target: string): string => `/api/conversations/${encodeURIComponent(target)}/messages`;

export function apiClient(app: ReturnType<typeof createApp> | Hono) {
  const call = async <T>(
    token: string | undefined,
    method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE",
    path: string,
    options: { readonly body?: unknown; readonly headers?: Record<string, string> } = {},
  ): Promise<ApiResult<T>> => {
    const response = await app.request(path, {
      method,
      headers: {
        ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
        ...(options.body === undefined ? {} : { "content-type": "application/json" }),
        ...options.headers,
      },
      body:
        options.body === undefined
          ? null
          : typeof options.body === "string"
            ? options.body
            : JSON.stringify(options.body),
    });
    const body = (await response.json()) as T & Partial<ApiErrorResponse>;
    return { status: response.status, body, error: body.error };
  };

  return {
    call,
    /** Signs a human actor into a same-origin browser session via `/auth/login`, returning a `WebSessionCaller` for cookie-authenticated routes. */
    async webLogin(actor: { readonly token: string }, host = DEFAULT_WEB_HOST): Promise<WebSessionCaller> {
      const origin = `http://${host}`;
      const response = await app.request("/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json", host, origin },
        body: JSON.stringify({ token: actor.token }),
      });
      if (response.status !== 200) throw new Error(`webLogin failed with HTTP ${response.status}`);
      const setCookie = response.headers.get("set-cookie") ?? "";
      const cookie = setCookie.split(";")[0] ?? "";
      if (!cookie.startsWith(`${SESSION_COOKIE}=`)) throw new Error("webLogin returned no session cookie");
      const { session_key: sessionKey } = (await response.json()) as LoginResponse;
      return { cookie, sessionKey, host, origin };
    },
    me: (caller: Caller) => call<MeResponse>(bearerOf(caller), "GET", "/api/me", { headers: credentials(caller) }),
    actors: (caller: Caller, target?: string) =>
      call<ActorsResponse>(caller.token, "GET", target === undefined ? "/api/actors" : `/api/actors?target=${encodeURIComponent(target)}`, {
        headers: credentials(caller),
      }),
    agent: (caller: Caller, handle: string) =>
      call<AgentDetailsResponse>(caller.token, "GET", `/api/agents/${encodeURIComponent(handle)}`, { headers: credentials(caller) }),
    agentUsage: (caller: Caller, handle: string, query = "") =>
      call<AgentUsageResponse>(caller.token, "GET", `/api/agents/${encodeURIComponent(handle)}/usage${query}`, { headers: credentials(caller) }),
    workspaceUsage: (caller: PublicationCaller, query = "") =>
      call<WorkspaceUsageResponse>(bearerOf(caller), "GET", `/api/usage${query}`, { headers: credentials(caller) }),
    markRead: (caller: Caller, target: string, body: unknown) =>
      call<MarkReadResponse>(caller.token, "POST", `/api/conversations/${encodeURIComponent(target)}/read`, {
        body,
        headers: credentials(caller),
      }),
    createTask: (caller: Caller, body: unknown) =>
      call<TaskResponse>(caller.token, "POST", "/api/tasks", { body, headers: credentials(caller) }),
    /** A refused start also lists what holds the Task up. */
    updateTask: (caller: Caller, reference: string, body: unknown) =>
      call<TaskResponse & Partial<Pick<TaskBlockedResponse, "blocked_by">>>(caller.token, "PATCH", `/api/tasks/${reference}`, {
        body,
        headers: credentials(caller),
      }),
    /** `approve` or `decline`. */
    decideTask: (caller: PublicationCaller, reference: string, verb: "approve" | "decline", body: unknown = {}) =>
      call<TaskResponse>(bearerOf(caller), "POST", `/api/tasks/${reference}/${verb}`, { body, headers: credentials(caller) }),
    taskWaitingAction: (caller: PublicationCaller, reference: string) =>
      call<TaskWaitingActionReviewResponse>(bearerOf(caller), "GET", `/api/tasks/${reference}/waiting-action`, { headers: credentials(caller) }),
    answerTask: (caller: Caller, reference: string, body: unknown, seen?: { upToSeq: number; messageIds?: readonly string[] }) =>
      call<TaskResponse & Partial<Pick<UnseenMessagesResponse, "unseen">>>(caller.token, "POST", `/api/tasks/${reference}/answer`, {
        body,
        headers: {
          ...credentials(caller),
          ...(seen === undefined
            ? {}
            : { [SEEN_UP_TO_SEQ_HEADER]: String(seen.upToSeq), [SEEN_MESSAGE_IDS_HEADER]: (seen.messageIds ?? []).join(",") }),
        },
      }),
    /** What a daemon sends after making a worktree for a Run's Task. */
    recordWorkspace: (caller: Caller, reference: string, body: unknown) =>
      call<TaskResponse>(caller.token, "PUT", `/api/tasks/${reference}/workspaces`, { body, headers: credentials(caller) }),
    task: (caller: Caller, reference: string) =>
      call<TaskResponse>(caller.token, "GET", `/api/tasks/${reference}`, { headers: credentials(caller) }),
    links: (caller: Caller, center: string) =>
      call<LinksResponse>(caller.token, "GET", `/api/links?center=${encodeURIComponent(center)}`, { headers: credentials(caller) }),
    /** `query` is a raw query string such as `?since=…`. */
    taskTrends: (caller: PublicationCaller, query: string) =>
      call<TaskTrendsResponse>(bearerOf(caller), "GET", `/api/tasks/day/trends${query}`, { headers: credentials(caller) }),
    /** `query` is a raw query string such as `?ready=true`. */
    tasks: (caller: Caller, query = "") =>
      call<TasksResponse>(caller.token, "GET", `/api/tasks${query}`, { headers: credentials(caller) }),
    createDoc: (caller: Caller, body: unknown) =>
      call<DocResponse>(caller.token, "POST", "/api/docs", { body, headers: credentials(caller) }),
    doc: (caller: Caller, reference: string) =>
      call<DocContentResponse>(caller.token, "GET", `/api/docs/${reference}`, { headers: credentials(caller) }),
    /** `version` is the raw value of `?version=`. */
    docVersion: (caller: PublicationCaller, reference: string, version: string) =>
      call<DocContentResponse>(bearerOf(caller), "GET", `/api/docs/${reference}?version=${version}`, { headers: credentials(caller) }),
    docs: (caller: Caller, query = "") => call<DocsResponse>(caller.token, "GET", `/api/docs${query}`, { headers: credentials(caller) }),
    /** A refusal of every edit carries the Doc as it is. */
    editDoc: (caller: Caller, reference: string, body: unknown) =>
      call<EditDocResponse & Partial<DocEditRefusedDetails & DocSettledDetails & UnreadDocCommentsDetails>>(caller.token, "POST", `/api/docs/${reference}/edits`, {
        body,
        headers: credentials(caller),
      }),
    /** A refusal carries what it was refused for. */
    submitDoc: (caller: Caller, reference: string, body: unknown) =>
      call<SubmitDocResponse & Partial<DocConflictDetails & OverwritesOthersDetails & DocSettledDetails & UnreadDocCommentsDetails>>(
        caller.token,
        "PUT",
        `/api/docs/${reference}/content`,
        { body, headers: credentials(caller) },
      ),
    updateDoc: (caller: Caller, reference: string, body: unknown) =>
      call<DocResponse>(caller.token, "PATCH", `/api/docs/${reference}`, { body, headers: credentials(caller) }),
    comments: (caller: Caller, reference: string, query = "", headers: Record<string, string> = {}) =>
      call<DocCommentsResponse>(caller.token, "GET", `/api/docs/${reference}/comments${query}`, {
        headers: { ...credentials(caller), ...headers },
      }),
    commentChange: (caller: PublicationCaller, reference: string, number: number) =>
      call<DocCommentChangeResponse>(bearerOf(caller), "GET", `/api/docs/${reference}/comments/${number}/change`, {
        headers: credentials(caller),
      }),
    markDocRead: (caller: Caller, reference: string, body: unknown) =>
      call<MarkDocReadResponse>(caller.token, "POST", `/api/docs/${reference}/read`, {
        body,
        headers: credentials(caller),
      }),
    comment: (caller: Caller, reference: string, body: unknown) =>
      call<DocCommentResponse>(caller.token, "POST", `/api/docs/${reference}/comments`, { body, headers: credentials(caller) }),
    publishReview: (caller: Caller, reference: string) =>
      call<PublishDocReviewResponse>(caller.token, "POST", `/api/docs/${reference}/review`, { body: {}, headers: credentials(caller) }),
    resolveComment: (caller: Caller, reference: string, number: number, resolved = true) =>
      call<DocCommentResponse>(caller.token, "PATCH", `/api/docs/${reference}/comments/${number}`, {
        body: { resolved },
        headers: credentials(caller),
      }),
    docPublication: (caller: PublicationCaller, reference: string) =>
      call<DocPublicationStateResponse>(bearerOf(caller), "GET", `/api/docs/${reference}/publication`, {
        headers: credentials(caller),
      }),
    saveDocPublicationDraft: (caller: PublicationCaller, reference: string, body: unknown) =>
      call<DocPublicationStateResponse & Partial<PublicationDraftChangedDetails>>(
        bearerOf(caller),
        "PUT",
        `/api/docs/${reference}/publication/draft`,
        { body, headers: credentials(caller) },
      ),
    discardDocPublicationDraft: (caller: PublicationCaller, reference: string) =>
      call<DocPublicationStateResponse>(bearerOf(caller), "DELETE", `/api/docs/${reference}/publication/draft`, {
        headers: credentials(caller),
      }),
    publishDocPreview: (caller: PublicationCaller, reference: string, body: unknown) =>
      call<DocPublicationStateResponse & Partial<PublicationDraftChangedDetails & PublicationPreflightRefusalDetails>>(
        bearerOf(caller),
        "POST",
        `/api/docs/${reference}/publication/publish`,
        { body, headers: credentials(caller) },
      ),
    revokeDocPublicLink: (caller: PublicationCaller, reference: string) =>
      call<DocPublicationStateResponse>(bearerOf(caller), "POST", `/api/docs/${reference}/publication/revoke`, {
        body: {},
        headers: credentials(caller),
      }),
    threads: (caller: Caller, target: string, previews?: string) =>
      call<ThreadsResponse>(caller.token, "GET", `/api/conversations/${encodeURIComponent(target)}/threads${previews === undefined ? "" : `?previews=${encodeURIComponent(previews)}`}`, {
        headers: credentials(caller),
      }),
    setWake: (caller: Caller, body: unknown) =>
      call<WakeResponse>(caller.token, "POST", "/api/wakes", { body, headers: credentials(caller) }),
    /** `query` is a raw query string such as `?conversation=T-3`. */
    wakes: (caller: Caller, query = "") => call<WakesResponse>(caller.token, "GET", `/api/wakes${query}`, { headers: credentials(caller) }),
    cancelWake: (caller: Caller, number: number | string) =>
      call<WakeResponse>(caller.token, "POST", `/api/wakes/${number}/cancel`, { body: {}, headers: credentials(caller) }),
    /** `query` is an optional raw query string such as `?include_read=true&limit=50`. */
    inbox: (caller: Caller, query = "") =>
      call<InboxResponse>(caller.token, "GET", `/api/inbox${query}`, { headers: credentials(caller) }),
    markAllRead: (caller: Caller, body: unknown) =>
      call<MarkAllReadResponse>(caller.token, "POST", "/api/inbox/read", { body, headers: credentials(caller) }),
    channels: (caller: Caller) =>
      call<ChannelsResponse>(caller.token, "GET", "/api/channels", { headers: credentials(caller) }),
    archiveChannel: (caller: Caller, id: string) =>
      call<ArchiveChannelResponse>(caller.token, "POST", `/api/channels/${encodeURIComponent(id)}/archive`, {
        body: {},
        headers: credentials(caller),
      }),
    setGuide: (caller: Caller, channel: string, doc: string | null) =>
      call<ChannelGuideResponse>(caller.token, "POST", `/api/channels/${encodeURIComponent(channel.replace(/^#/, ""))}/guide`, {
        body: { doc },
        headers: credentials(caller),
      }),
    watch: (caller: Caller, target: string, on: boolean, handle?: string) =>
      call<WatchResponse>(caller.token, "POST", `/api/conversations/${encodeURIComponent(target)}/watch`, {
        body: { on, ...(handle === undefined ? {} : { handle }) },
        headers: credentials(caller),
      }),
    pin: (caller: Caller, target: string, pinned: boolean) =>
      call<PinChannelResponse>(caller.token, "POST", `/api/conversations/${encodeURIComponent(target)}/pin`, {
        body: { pinned },
        headers: credentials(caller),
      }),
    sidebarOrder: (caller: Caller, body: unknown) =>
      call<SidebarOrderResponse>(caller.token, "PUT", "/api/sidebar/order", { body, headers: credentials(caller) }),
    runs: (caller: Caller, query = "") =>
      call<RunsResponse>(caller.token, "GET", `/api/runs${query}`, { headers: credentials(caller) }),
    stopRun: (caller: Caller, runId: string) =>
      call<{ readonly stopped: boolean; readonly run_id: string }>(caller.token, "POST", `/api/runs/${encodeURIComponent(runId)}/stop`, {
        body: {},
        headers: credentials(caller),
      }),
    runLogs: (caller: Caller, runId: string, query = "") =>
      call<unknown>(caller.token, "GET", `/api/runs/${encodeURIComponent(runId)}/logs${query}`, {
        headers: credentials(caller),
      }),
    discuss: (caller: Caller, target: string, body: DiscussRequestBody = {}) =>
      call<PanelResponse>(caller.token, "POST", `/api/conversations/${encodeURIComponent(target)}/discuss`, {
        body,
        headers: credentials(caller),
      }),
    reviewTask: (caller: Caller, ref: string, body: TaskReviewRequestBody = {}) =>
      call<PanelResponse>(caller.token, "POST", `/api/tasks/${encodeURIComponent(ref)}/review`, {
        body,
        headers: credentials(caller),
      }),
    panel: (caller: Caller, id: string, query = "") =>
      call<PanelResponse>(caller.token, "GET", `/api/panels/${encodeURIComponent(id)}${query}`, {
        headers: credentials(caller),
      }),
    /** `query` is a raw query string such as `?after=3&limit=10`. */
    read: (caller: Caller, target: string, query = "") =>
      call<ReadMessagesResponse>(caller.token, "GET", messagesPath(target) + query, { headers: credentials(caller) }),
    previewSend: (caller: Caller, target: string, content: string) =>
      call<SendPreviewResponse>(caller.token, "POST", `${messagesPath(target)}/preview`, { body: { content }, headers: credentials(caller) }),
    send: (
      caller: Caller,
      target: string,
      message: string | SendMessageBody,
      headers: Record<string, string> = {},
    ): Promise<SendResult> =>
      call(caller.token, "POST", messagesPath(target), {
        body: typeof message === "string" ? { content: message } : message,
        headers: { ...credentials(caller), ...headers },
      }),
  };
}

export type ApiClient = ReturnType<typeof apiClient>;

/** Serves the app on a free loopback port, for tests that need a real socket. */
export function listen(app: Pick<Hono, "fetch">): Promise<{ readonly url: string; close(): Promise<void> }> {
  return new Promise((resolve) => {
    const server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, (info) => {
      resolve({
        url: `http://127.0.0.1:${info.port}`,
        close: () => new Promise((closed) => server.close(() => closed())),
      });
    });
  });
}
