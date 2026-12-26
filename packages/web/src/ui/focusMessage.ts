/**
 * Bringing one message of a loaded conversation into view (`?m=<seq>`, T-212): earlier pages are loaded until it
 * is held, as "Show message in channel" does. Loading earlier pages reads them as scrolling up would.
 */

import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";

import type { MessageDto } from "@pier/shared/protocol";
import { toasts } from "@pier/design/kit";

import type { Api } from "../api/client.ts";
import { lastSeq, type Timeline } from "../messages/timeline.ts";
import { distantDeletedRoot, loadEarlierToSeq, timelineKey } from "../messages/timelineStore.ts";
import { useSession } from "./session.ts";

/** The `conv_seq` to scroll to: `seq` once it is loaded, else the earliest loaded message; undefined when there is none. */
export async function bringIntoView(api: Api, queries: QueryClient, target: string, seq: number): Promise<number | undefined> {
  const reached = await loadEarlierToSeq(api, queries, target, seq);
  const held = queries.getQueryData<Timeline>(timelineKey(target));
  if (held === undefined || held.messages.length === 0) return undefined;
  if (reached) {
    if (lastSeq(held) >= seq) return seq;
    toasts.add({ title: `There is no message #${seq} here yet.`, timeout: 4000 });
    return undefined;
  }
  toasts.add({
    title: `Message #${seq} is further back in history`,
    description: "Scrolled to the earliest loaded messages. Click Load earlier messages to continue.",
  });
  return held.messages[0]?.conv_seq;
}

/**
 * `?m=<seq>` (T-212): once the conversation `target` is loaded, bring message `seq` into view, loading earlier pages as
 * needed, and hand the message to scroll to to `locate`. Once per `seq`, so the list's own updates do not repeat it.
 */
export function useFocusMessage(target: string, seq: number | undefined, loaded: boolean, locate: (seq: number, deletedRoot?: MessageDto) => void): void {
  const { api } = useSession();
  const queries = useQueryClient();
  const focusedRef = useRef<number | undefined>(undefined);
  const locateRef = useRef(locate);
  locateRef.current = locate;
  useEffect(() => {
    if (seq === undefined) {
      focusedRef.current = undefined;
      return;
    }
    if (!loaded || focusedRef.current === seq) return;
    focusedRef.current = seq;
    const deleted = distantDeletedRoot(queries, target, seq);
    if (deleted) {
      locateRef.current(seq, deleted);
      return;
    }
    void bringIntoView(api, queries, target, seq).then(
      (found) => {
        if (found !== undefined) locateRef.current(found);
      },
      (error: unknown) => console.error("Bringing the message into view failed:", error),
    );
  }, [api, queries, target, seq, loaded]);
}
