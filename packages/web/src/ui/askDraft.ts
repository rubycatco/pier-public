import { useCallback, useSyncExternalStore } from "react";

import type { TaskDto } from "@pier/shared/protocol";

import type { TaskFormDraft } from "../tasks/taskFormDrafts.ts";
import { useSession } from "./session.ts";

/** What is written or chosen so far for the one thing `task` asks (`asksOf`). */
export function useAskDraft({ ref }: TaskDto, request: string | null): TaskFormDraft {
  const { taskDrafts } = useSession();
  const subscribe = useCallback((notify: () => void) => taskDrafts.subscribe(ref, notify), [taskDrafts, ref]);
  return useSyncExternalStore(subscribe, () => taskDrafts.get(ref, request));
}
