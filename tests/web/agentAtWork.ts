// An agent at work in one of its Runs, doing through the server what `pier` does there. No runner takes part.

import { runs } from "../../packages/server/src/db/schema.ts";
import { startRun } from "../../packages/server/src/db/testing.ts";
import { RUN_ID_HEADER, type DocCommentResponse, type DocCommentsResponse, type DocResponse, type SendMessageResponse } from "../../packages/shared/src/protocol/index.ts";
import type { WebStack } from "./stack.ts";

export const messagesOf = (target: string) => `/api/conversations/${encodeURIComponent(target)}/messages`;

/** What the agent does in the Run. */
export function worker({ server, workspace }: Pick<WebStack, "server" | "workspace">, runId: string) {
  const call = async <T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> => {
    const response = await fetch(`${server.url}${path}`, {
      method,
      headers: { authorization: `Bearer ${workspace.runnerToken}`, [RUN_ID_HEADER]: runId, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!response.ok) throw new Error(`${method} ${path} failed (${response.status}): ${await response.text()}`);
    return (await response.json()) as T;
  };
  return {
    runId,
    make: async (title: string, content: string) => (await call<DocResponse>("POST", "/api/docs", { title, content, home: null })).doc.ref,
    change: (ref: string, old_text: string, new_text: string) => call("POST", `/api/docs/${ref}/edits`, { edits: [{ old_text, new_text }] }),
    say: async (target: string, content: string) => (await call<SendMessageResponse>("POST", messagesOf(target), { content, force: true })).message,
    /** Its new messages, which are then read. */
    read: (target: string) => call("GET", messagesOf(target)),
    comments: (ref: string) => call<DocCommentsResponse>("GET", `/api/docs/${ref}/comments`),
    answer: async (ref: string, reply_to: number, body: string) => (await call<DocCommentResponse>("POST", `/api/docs/${ref}/comments`, { body, reply_to })).comment,
  };
}

/** An agent has one Run outside its Tasks: the case before left its own. */
export async function workIn(web: Pick<WebStack, "database" | "server" | "workspace">, targetConversationId: string) {
  const { db } = web.database;
  await db.update(runs).set({ status: "stopped", endedAt: new Date() });
  return worker(web, (await db.transaction((tx) => startRun(tx, web.workspace, { targetConversationId }))).id);
}
