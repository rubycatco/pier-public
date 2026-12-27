import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";

import type { MessageDto } from "@pier/shared/protocol";

import { commentMessages, needsEarlierMessages } from "../docs/docNews.ts";
import type { Thread } from "../docs/docPage.ts";
import { firstSeq, type Timeline } from "../messages/timeline.ts";
import { loadEarlier, openTimeline, timelineKey } from "../messages/timelineStore.ts";
import { useSession } from "./session.ts";

/**
 * The messages of a Doc's own conversation, as its Discussion holds them and kept up to date the same way. Read only once
 * `wanted`, and never marked read here.
 */
export function useDocMessages(docRef: string, wanted: boolean) {
  const { api } = useSession();
  const { data, isError } = useQuery({ queryKey: timelineKey(docRef), queryFn: () => openTimeline(api, docRef), enabled: wanted, staleTime: Infinity, gcTime: 0 });
  return { held: data, isError };
}

/** By a comment's number the message that published it. Older messages are read as far back as the threads on screen go. */
export function useCommentMessages(docRef: string, shown: readonly Thread[]): ReadonlyMap<number, MessageDto> {
  const { api } = useSession();
  const queries = useQueryClient();
  const { held } = useDocMessages(docRef, shown.length > 0);
  const messages = held?.messages;
  const found = useMemo(() => commentMessages(messages ?? []), [messages]);
  const [stoppedAt, setStoppedAt] = useState<readonly MessageDto[]>();
  const earlier = held !== undefined && messages !== stoppedAt && needsEarlierMessages(shown, held, found);
  // One page at a time: with it `messages` is another, and asks again while something is still missing.
  useEffect(() => {
    if (!earlier || messages === undefined) return;
    const first = messages.at(0)?.conv_seq;
    void loadEarlier(api, queries, docRef).catch(() => undefined).then(() => {
      const now = queries.getQueryData<Timeline>(timelineKey(docRef));
      // It failed: not again before the conversation moves.
      if (now !== undefined && firstSeq(now) === first) setStoppedAt(now.messages);
    });
  }, [earlier, messages, api, queries, docRef]);
  return found;
}
