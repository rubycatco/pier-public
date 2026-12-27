import { useContext, useMemo, useState } from "react";

import { summarizeThreadTopic, type DocCommentDto, type DocCommentsResponse } from "@pier/shared/protocol";

import { openFrom } from "../backTo.ts";
import { commentHref, commentsForVisit, nextInDoc } from "../docs/docsForMe.ts";
import { readThroughStep } from "../messages/unreadThreadQueue.ts";
import { hashForDoc } from "../routes.ts";
import { InsidePane } from "./PaneContext.ts";
import { useUnread } from "./NextFromThreads.tsx";
import { NextLink, NextUnreadThread } from "./NextUnread.tsx";

/** As much of a comment as the widest foot has room for. */
const EXCERPT_CHARS = 160;

/** The comments for the reader in the Doc on screen, and those of them they were brought to, for as long as it is open. */
export interface CommentsForMe {
  readonly numbers: readonly number[];
  readonly visited: ReadonlySet<number>;
}

/** Kept from the first answer on: showing the comments reads them all at once, and the server then names none (T-2172). */
export function useCommentsForMe(comments: DocCommentsResponse | undefined, landedAt: number | undefined): CommentsForMe {
  const [numbers, setNumbers] = useState<readonly number[]>([]);
  const [visited, setVisited] = useState<ReadonlySet<number>>(new Set());
  const now = commentsForVisit(numbers, comments?.for_me);
  if (now !== numbers) setNumbers(now);
  if (landedAt !== undefined && !visited.has(landedAt)) setVisited(new Set([...visited, landedAt]));
  return useMemo(() => ({ numbers, visited }), [numbers, visited]);
}

/**
 * The foot of a Doc with something for the reader (T-2172): the next comment for them here, however the Doc was opened,
 * then the message in its Discussion that mentions them, and once nothing here is left, opened from the Threads page,
 * what is unread elsewhere, as at the foot of a thread.
 */
export function DocForMeFoot({ docRef, forMe, comments }: { readonly docRef: string; readonly forMe: CommentsForMe; readonly comments: readonly DocCommentDto[] }) {
  const inside = useContext(InsidePane);
  const { mine, others, fromThreads } = useUnread(docRef.toUpperCase());
  const [hadSome, setHadSome] = useState(false);
  if (!hadSome && (mine !== undefined || forMe.numbers.length > 0)) setHadSome(true);
  const next = nextInDoc(forMe.numbers, forMe.visited, mine);
  if (next?.kind === "comment") {
    const comment = comments.find(({ number }) => number === next.number);
    const says = comment && `${comment.author}: ${summarizeThreadTopic(comment.body, EXCERPT_CHARS) ?? ""}`;
    // Until the comments count as read, the inbox does not say whether a mention waits behind them.
    const left = mine?.about === "comment" ? undefined : next.left + (mine === undefined ? 0 : 1) + others.length;
    return (
      <NextLink href={commentHref(docRef, next.number)} beside={inside} label={`Next unread comment for you: [${next.number}]${says === undefined ? "" : ` ${says}`}`} left={left} mark={`${docRef}:${next.number}`}>
        <span className="shrink-0 font-mono text-ink-500 tabular-nums dark:text-ink-400">[{next.number}]</span>
        <span className="min-w-0 flex-1 truncate">{says}</span>
      </NextLink>
    );
  }
  if (next?.kind === "mention") {
    const { href, latest } = next.doc;
    const says = latest && `${latest.sender}: ${latest.text}`;
    return (
      <NextLink
        href={href} beside={inside} label={`Next unread message for you, in the Discussion${says === undefined ? "" : `: ${says}`}`} left={1 + others.length} mark={docRef}
        // Opened from the Docs list or a link, the Discussion's way back is this Doc.
        onOpen={inside || fromThreads ? undefined : () => openFrom(href, hashForDoc(docRef))}
      >
        <span className="shrink-0">Discussion</span>
        <span className="min-w-0 flex-1 truncate">{says}</span>
      </NextLink>
    );
  }
  return fromThreads ? <NextUnreadThread parent={undefined} step={readThroughStep(others, { wasUnread: hadSome, isUnread: next !== undefined })} /> : null;
}
