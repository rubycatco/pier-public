import { useEffect } from "react";
import { useQuery } from "@tanstack/react-query";
import { ApiError, type Api } from "../api/client.ts";
import { hashForBoard, navigateHash } from "../routes.ts";
import { useSession } from "./session.ts";

export async function resolveNotification(api: Pick<Api, "me" | "task">, actorId: string, ref: string): Promise<string> {
  if ((await api.me()).actor.id !== actorId) return "#/inbox";
  try {
    const { task } = await api.task(ref);
    return hashForBoard(task.ref);
  } catch (e) {
    if (e instanceof ApiError && (e.status === 403 || e.status === 404)) return "#/inbox";
    throw e;
  }
}

export function NotificationTarget({ actorId, taskRef }: { actorId: string; taskRef: string }) {
  const { api } = useSession();
  const lookup = useQuery({
    queryKey: ["notification", actorId, taskRef],
    queryFn: () => resolveNotification(api, actorId, taskRef),
    gcTime: 0, staleTime: 0, refetchOnMount: "always",
  });
  useEffect(() => {
    if (lookup.isSuccess && lookup.isFetchedAfterMount && !lookup.isFetching) navigateHash(lookup.data, "replace");
  }, [lookup.data, lookup.isSuccess, lookup.isFetchedAfterMount, lookup.isFetching]);
  return <div className="m-auto p-4" role="status">
    {lookup.isError ? <button type="button" onClick={() => void lookup.refetch()}>Could not open this notification. Try again</button> : "Opening task…"}
  </div>;
}
