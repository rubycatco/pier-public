import { useMemo } from "react";

import { mergeTasksById } from "../tasks/board.ts";
import type { LiveSources } from "../tasks/shortLine.ts";
import { useActors, useInbox, useRuns, useSession, useTasks, useTasksWaitingOnMe, useWakes } from "./session.ts";

/**
 * What is read beside Tasks to say how they stand; what is missing or failed to refresh is left out, not guessed.
 * `withWakes` is off while none of the Tasks could be waiting for its agent to come back.
 */
export function useLiveSources(withWakes = true) {
  const { me } = useSession();
  const actors = useActors();
  const runs = useRuns();
  const wakes = useWakes(undefined, withWakes);
  const agents = useMemo(() => new Set(
    actors.data?.actors.filter((actor) => actor.kind === "agent").map((actor) => actor.handle),
  ), [actors.data]);
  const live = useMemo((): LiveSources => ({
    me: me.handle,
    viewerKind: me.kind,
    agents: actors.isError || actors.data === undefined ? undefined : agents,
    runs: runs.isError ? undefined : runs.data?.runs,
    queued: runs.isError ? undefined : runs.data?.queued,
    wakes: wakes.isError ? undefined : wakes.data?.wakes,
    background: runs.isError ? undefined : runs.data?.background,
  }), [me.handle, me.kind, actors.data, actors.isError, agents, runs.data, runs.isError, wakes.data, wakes.isError]);
  return { live, actors, agents, runs, wakes };
}

/** Board and Activity share the same query cache and the same rules for missing or stale signals. */
export function useLiveWork() {
  const open = useTasks("open");
  const waiting = useTasksWaitingOnMe();
  const { data: inbox, isError: inboxError, isPlaceholderData: inboxFromKept } = useInbox();
  const { live, actors, agents, runs, wakes } = useLiveSources();

  const sources = useMemo(() => ({
    ...live,
    open: mergeTasksById(open.data?.tasks ?? [], waiting.data?.tasks ?? []),
    inbox: inbox?.entries ?? [],
    // Read or not, a request in a message waits until decided: Activity lists it as the Board's Decisions do (T-1186).
    requests: inbox?.requests,
    tasksFresh: !open.isError && open.data !== undefined && !open.isPlaceholderData,
  }), [open.data, open.isError, open.isPlaceholderData, waiting.data, inbox, live]);
  return { sources, open, waiting, inbox, inboxError, inboxFromKept, actors, agents, runs, wakes };
}
