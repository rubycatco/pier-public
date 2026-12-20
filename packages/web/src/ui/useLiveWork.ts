import { useMemo } from "react";

import { mergeTasksById } from "../tasks/board.ts";
import { useActors, useInbox, useRuns, useSession, useTasks, useTasksWaitingOnMe, useWakes } from "./session.ts";

/** Board and Activity share the same query cache and the same rules for missing or stale signals. */
export function useLiveWork() {
  const { me } = useSession();
  const open = useTasks("open");
  const waiting = useTasksWaitingOnMe();
  const { data: inbox, isError: inboxError } = useInbox();
  const actors = useActors();
  const runs = useRuns();
  const wakes = useWakes();
  const agents = useMemo(() => new Set(
    actors.data?.actors.filter((actor) => actor.kind === "agent").map((actor) => actor.handle),
  ), [actors.data]);

  const sources = useMemo(() => ({
    open: mergeTasksById(open.data?.tasks ?? [], waiting.data?.tasks ?? []),
    inbox: inbox?.entries ?? [],
    // Read or not, a request in a message waits until decided: Activity lists it as the Board's Decisions do (T-1186).
    requests: inbox?.requests,
    runs: runs.isError ? undefined : runs.data?.runs,
    queued: runs.isError ? undefined : runs.data?.queued,
    wakes: wakes.isError ? undefined : wakes.data?.wakes,
    agents: actors.isError || actors.data === undefined ? undefined : agents,
    viewerKind: me.kind,
    tasksFresh: !open.isError && open.data !== undefined,
    me: me.handle,
  }), [
    open.data, open.isError, waiting.data, inbox, actors.data, actors.isError, agents,
    runs.data, runs.isError, wakes.data, wakes.isError, me.kind, me.handle,
  ]);
  return { sources, open, waiting, inbox, inboxError, actors, agents, runs, wakes };
}
