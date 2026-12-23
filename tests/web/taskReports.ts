import type { InboxResponse, MessageDto, TaskDto } from "../../packages/shared/src/protocol/index.ts";
import type { WebApi } from "./harness.ts";

export const THREADS_HASH = "#/threads";

export const taskReportHelpers = (api: WebApi, agent: { readonly handle: string; readonly token: string }, channel: string) => {
  const post = async (target: string, content: string, token?: string) =>
    (await api<{ message: MessageDto }>("POST", `/api/conversations/${encodeURIComponent(target)}/messages`, { content, force: true }, token)).message;
  const update = (ref: string, body: object) => api("PATCH", `/api/tasks/${ref}`, body, agent.token);
  const makeTask = async (seq: number, title: string, target = channel) => {
    const { task } = await api<{ task: TaskDto }>("POST", "/api/tasks", { title, assignee: agent.handle, from_message: { target, seq } }, agent.token);
    await update(task.ref, { status: "in_progress" });
    return task.ref;
  };
  const unreadOf = async (seq: number) => {
    const inbox = await api<InboxResponse>("GET", "/api/inbox?kind=thread");
    return inbox.entries.find((entry) => entry.conversation.target === `${channel}:${seq}`)?.unread ?? 0;
  };
  return { post, update, makeTask, unreadOf };
};
