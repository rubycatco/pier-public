import type { QueryClient } from "@tanstack/react-query";

import type { MessageDto, ReadMessagesResponse, ThreadsResponse } from "@pier/shared/protocol";
import type { Api, PageQuery } from "../api/client.ts";
import { mobilePreviewQuery, queryPrefix, queryRefresherOf, type QueryRefresher } from "../sync/queryRefresh.ts";
import { NOT_STARTED, type Timeline } from "./timeline.ts";

/** Keep replacements only until the first page, backfill or catch-up already on the wire has settled. */
const pending = new WeakMap<Api, Set<MessageDto[]>>();
export async function readPage(api: Api, target: string, page: PageQuery): Promise<ReadMessagesResponse> {
  const reads = pending.get(api) ?? new Set<MessageDto[]>();
  pending.set(api, reads);
  const events: MessageDto[] = [];
  reads.add(events);
  try {
    let result = await api.messages(target, page);
    for (const event of events) {
      if (result.conversation.id === event.conversation_id) result = replaceRoot(result, event);
    }
    return result;
  } finally {
    reads.delete(events);
  }
}

/** Replace only the same sequence in the same parent. Do not overwrite concurrent appends, receipts or scroll history. */
function replaceRoot<T extends Timeline | ReadMessagesResponse>(held: T, event: MessageDto): T {
  const at = event.conv_seq - (held.messages[0]?.conv_seq ?? 0);
  if (held.messages[at]?.conv_seq !== event.conv_seq || held.messages[at]?.thread_deleted) return held;
  return {
    ...held,
    messages: held.messages.with(at, event),
    thread_summaries: held.thread_summaries?.filter((each) => each.seq !== event.conv_seq),
  };
}

export function recordDeletedThread(api: Api, queries: QueryClient, event: MessageDto): void {
  const { conversation_id: parent, conv_seq: seq } = event;
  const rootKey = ["thread-root", parent, seq];
  for (const events of pending.get(api) ?? []) events.push(event);
  if (!queries.getQueryData<MessageDto>(rootKey)?.thread_deleted) {
    void queries.cancelQueries({ queryKey: rootKey });
    queries.setQueryData(rootKey, event);
  }
  queries.setQueriesData<Timeline>(queryPrefix("timeline"), (held) =>
    held?.conversation?.id === parent ? replaceRoot(held, event) : undefined,
  );
  // The pane and a Threads row share the parent UUID key, except for a row addressed by handle in an old DM.
  for (const query of queries.getQueryCache().findAll(queryPrefix("thread-root"))) {
    const root = query.state.data as MessageDto | undefined;
    if (root?.conversation_id !== parent || root.conv_seq !== seq || root.thread_deleted) continue;
    void queries.cancelQueries({ queryKey: query.queryKey });
    queries.setQueryData(query.queryKey, event);
  }
  const replies = ["timeline", `${parent}:${seq}`];
  void queries.cancelQueries({ queryKey: replies });
  queries.setQueriesData<Timeline>({ queryKey: replies }, () => NOT_STARTED);
  queries.setQueriesData<ThreadsResponse | null>(queryPrefix("threads", parent), (list) =>
    list ? { threads: list.threads.filter((each) => each.seq !== seq) } : undefined,
  );
}

/** HTTP success already carries the new line. For a socket event or a 404, only that line proves deletion. */
export async function syncDeletedThread(
  api: Api,
  queries: QueryClient,
  parent: string,
  seq: number,
  replacement?: MessageDto,
  refresher: QueryRefresher = queryRefresherOf(queries),
): Promise<boolean> {
  const event = replacement ?? (await api.messages(parent, { after: seq - 1, limit: 1 })).messages[0];
  if (!event?.thread_deleted || event.conversation_id !== parent || event.conv_seq !== seq) return false;
  recordDeletedThread(api, queries, event);
  const preview = mobilePreviewQuery(parent);
  queries.removeQueries({ ...preview, type: "inactive" });
  await refresher.refresh(
    queryPrefix("threads"), queryPrefix("inbox"), preview, queryPrefix("refPreview"),
    queryPrefix("saved"), queryPrefix("refs"), queryPrefix("tasks"), queryPrefix("search"), queryPrefix("wakes", "all"),
  );
  return true;
}
