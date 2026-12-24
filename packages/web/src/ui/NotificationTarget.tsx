import { useEffect } from "react";
import { useQuery } from "@tanstack/react-query";
import { ApiError, type Api } from "../api/client.ts";
import type { PushTarget } from "../pushTarget.ts";
import { withMessage } from "../routeHash.ts";
import { hashForBoard, hashForDoc, hashForTarget, INBOX_HASH, navigateHash } from "../routes.ts";
import { PageSkyAhead } from "./PageSky.tsx";
import { useSession } from "./session.ts";

/** Where a tapped notification goes, and the history state that opens a Doc's comments at the one it is about. */
export interface NotificationLanding {
  readonly hash: string;
  readonly state?: { readonly activityComments: string; readonly fromActivity: string; readonly comment: number };
}

/**
 * Opens what a notification is about for the person it was for, once the server says they may still see it; anything
 * else goes to the inbox. A message is looked up by its conversation's id, so a channel renamed since still leads there.
 */
export async function resolveNotification(
  api: Pick<Api, "me" | "task" | "messages">,
  actorId: string,
  target: PushTarget,
): Promise<NotificationLanding> {
  const inbox = { hash: INBOX_HASH };
  if ((await api.me()).actor.id !== actorId) return inbox;
  try {
    switch (target.kind) {
      case "task":
        return { hash: hashForBoard((await api.task(target.ref)).task.ref) };
      case "message": {
        // `peek` (api/client.ts): looking the message up does not mark it read.
        const { conversation } = await api.messages(target.conversation, { after: target.seq - 1, limit: 1 });
        return { hash: withMessage(hashForTarget(conversation.target), target.seq) };
      }
      case "doc_comment":
        // The Doc page says itself when the Doc is gone or out of sight.
        return {
          hash: hashForDoc(target.doc),
          state: { activityComments: target.doc, fromActivity: INBOX_HASH, comment: target.comment },
        };
    }
  } catch (e) {
    if (e instanceof ApiError && (e.status === 403 || e.status === 404)) return inbox;
    throw e;
  }
}

export function NotificationTarget({ actorId, target }: { actorId: string; target: PushTarget }) {
  const { api } = useSession();
  const lookup = useQuery({
    queryKey: ["notification", actorId, target],
    queryFn: () => resolveNotification(api, actorId, target),
    gcTime: 0, staleTime: 0, refetchOnMount: "always",
  });
  useEffect(() => {
    if (lookup.isSuccess && lookup.isFetchedAfterMount && !lookup.isFetching) {
      navigateHash(lookup.data.hash, "replace", lookup.data.state ?? null);
    }
  }, [lookup.data, lookup.isSuccess, lookup.isFetchedAfterMount, lookup.isFetching]);
  return <>
    <PageSkyAhead />
    <div className="m-auto p-4" role="status">
      {lookup.isError ? <button type="button" onClick={() => void lookup.refetch()}>Could not open this notification. Try again</button> : "Opening…"}
    </div>
  </>;
}
