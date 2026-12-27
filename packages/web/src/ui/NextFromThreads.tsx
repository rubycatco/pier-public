import { useMemo, useState } from "react";

import type { DocForMe } from "../docs/docsForMe.ts";
import { answered } from "../kept/kept.ts";
import { unreadEverywhere } from "../messages/unreadEverywhere.ts";
import { readThroughStep, type UnreadItem } from "../messages/unreadThreadQueue.ts";
import { useThreadInbox } from "./session.ts";
import { NextUnreadThread, useOpenedFromThreads, type FromThreadsProps } from "./NextUnread.tsx";
import { useDocsForMe } from "./useDocsForMe.ts";

interface Unread {
  /** What is unread for the reader in the Doc that is open. */
  readonly mine: DocForMe | undefined;
  /** What the Threads page would offer besides; none when the page was not opened from there, or that is not known yet. */
  readonly others: readonly UnreadItem[];
  readonly fromThreads: boolean;
}

/** What is unread for someone who has `target` open, a thread or a Doc. */
export function useUnread(target: string): Unread {
  const { docs, loaded } = useDocsForMe();
  const threads = answered(useThreadInbox())?.entries;
  const fromThreads = useOpenedFromThreads() && loaded && threads !== undefined;
  const others = useMemo(() => (fromThreads ? unreadEverywhere(threads, docs, target) : []), [fromThreads, threads, docs, target]);
  return { mine: docs.find((doc) => doc.target === target), others, fromThreads };
}

/**
 * The foot of a thread opened from the Threads page (T-1213), and of a Doc's Discussion opened there for a message in it
 * (T-2172): what is unread next, wherever it is. After the Discussion, comments still unread on its Doc come first.
 */
export function NextFromThreads({ target, thread }: FromThreadsProps) {
  const { mine, others, fromThreads } = useUnread(target);
  const [hadSome, setHadSome] = useState(false);
  if (!hadSome && mine !== undefined) setHadSome(true);
  if (!fromThreads) return null;
  const queue = mine?.about === "comment" ? [mine, ...others] : others;
  return <NextUnreadThread parent={undefined} step={readThroughStep(queue, thread ?? { wasUnread: hadSome, isUnread: mine?.about === "mention" })} />;
}
