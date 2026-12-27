/** The foot of what was opened unread: what is unread next (T-1193). In a channel, on the Threads page and in a Doc. */
import { useContext, type ReactNode } from "react";

import { Icon, UnreadBadge } from "@pier/design/bits";

import { currentPushedFrom } from "../backTo.ts";
import { unreadThreadHref } from "../messages/threadInbox.ts";
import { oneLineTopic } from "../messages/threadTopic.ts";
import { describeUnreadThread, type readThroughStep, type ReadThroughStep } from "../messages/unreadThreadQueue.ts";
import { ALL_THREADS_HASH, hashForTarget, isPlainLeftClick, navigateHash, placeFromHash, THREADS_HASH } from "../routes.ts";
import { createLazyComponent, LazySlot } from "./LazySlot.tsx";
import { PaneContext } from "./PaneContext.ts";
import { RefStub } from "./RefStub.tsx";

/**
 * Whether the thread on screen was opened from the Threads page (T-1213): beside it on a wide screen, or as a page of
 * its own on a phone, whose back control returns there. Its foot then offers the next unread thread anywhere. A Doc and its
 * Discussion ask the same (T-2172).
 */
export function useOpenedFromThreads(): boolean {
  const pane = useContext(PaneContext);
  const base = pane === null ? undefined : placeFromHash(pane.base);
  const from = currentPushedFrom();
  // Either of its views (T-1241).
  return (base?.kind === "activity" && base.threads === true) || from === THREADS_HASH || from === ALL_THREADS_HASH;
}

export interface FromThreadsProps {
  /** `#general:12`, or `D-12` for its Discussion. */
  readonly target: string;
  /** A thread's own word on whether it was unread and still is; for a Discussion its Doc's entry says. */
  readonly thread?: Parameters<typeof readThroughStep>[1] | undefined;
}

const LazyNextFromThreads = createLazyComponent(async () => (await import("./NextFromThreads.tsx")).NextFromThreads);
/** The Threads page asks for it ahead, so that it is there when a thread opens. */
export const preloadNextFromThreads = LazyNextFromThreads.preload;

/** `NextFromThreads`, for what was opened from the Threads page alone: a channel's own page does without. */
export function NextFromThreadsSlot(props: FromThreadsProps) {
  return <LazySlot resetKey={props.target} quiet><LazyNextFromThreads {...props} /></LazySlot>;
}

/**
 * The foot's link to what is unread next. It takes the place of what is open, so one close (or back) goes where the first
 * was opened from however many were read (T-1193:10): `beside` a list the pane moves on in place, and a page opened from
 * Threads is replaced, keeping its way back.
 */
export function NextLink({ href, beside, label, left, mark, onOpen, children }: {
  readonly href: string;
  readonly beside: boolean;
  /** For screen readers and the tooltip. */
  readonly label: string;
  /** How many are left with this one; undefined while that is not known. */
  readonly left: number | undefined;
  /** What it leads to, for a test. */
  readonly mark: string | number;
  /** Opens it another way. */
  readonly onOpen?: (() => void) | undefined;
  readonly children: ReactNode;
}) {
  const pane = useContext(PaneContext);
  return (
    <a
      href={href}
      data-next-unread-thread={mark}
      aria-label={label}
      title={label}
      onClick={(event) => {
        if (!isPlainLeftClick(event)) return;
        event.preventDefault();
        if (onOpen !== undefined) onOpen();
        else if (beside && pane !== null) pane.step(href);
        else navigateHash(href, "replace", history.state);
      }}
      className="flex min-w-0 shrink-0 items-center gap-2 border-t border-hairline px-4 py-1.5 text-xs text-ink-600 no-underline transition-colors hover:bg-ink-100/70 print:hidden dark:text-ink-300 dark:hover:bg-ink-800/60"
    >
      <span className="shrink-0 font-medium text-ink-800 dark:text-ink-100">Next unread</span>
      {children}
      {left !== undefined && <span className="shrink-0 text-ink-500 tabular-nums dark:text-ink-400">{left === 1 ? "last" : `${left} left`}</span>}
      <Icon name="next" className="size-3.5 shrink-0 text-ink-400" />
    </a>
  );
}

/**
 * The foot of a thread opened unread (T-1193): the next unread thread of the same channel (`parent`), or of any when
 * it was opened from the Threads page (`parent` undefined, T-1213), a Doc with something for the reader among them
 * (T-2172); after the last, that none is left.
 */
export function NextUnreadThread({ parent, step }: { readonly parent: string | undefined; readonly step: ReadThroughStep | undefined }) {
  const pane = useContext(PaneContext);
  if (step === undefined) return null;
  if (step.kind === "done") {
    return (
      <p
        role="status"
        data-unread-threads-done
        className="flex min-w-0 shrink-0 items-center gap-2 border-t border-hairline px-4 py-1.5 text-xs text-ink-600 print:hidden dark:text-ink-300"
      >
        <Icon name="check" className="size-3.5 text-emerald-600 dark:text-emerald-400" />
        <span className="truncate">{parent === undefined ? "No more unread threads" : `No more unread threads in ${parent}`}</span>
      </p>
    );
  }
  const { next, left } = step;
  const label = `Next unread ${next.kind === "doc" ? "Doc" : "thread"}, ${left === 1 ? "the last one" : `${left} left`}: ${describeUnreadThread(next)}`;
  // From the Threads page, where its row there would open it (T-1213); in a channel, as before.
  const href = next.kind === "doc" ? next.href : parent === undefined ? unreadThreadHref(next.target, next.needsMeSeq) : hashForTarget(next.target);
  const besidePage = pane !== null && (parent !== undefined || placeFromHash(pane.base)?.kind === "activity");
  return (
    <NextLink href={href} beside={besidePage} label={label} left={left} mark={next.kind === "doc" ? next.target : next.seq}>
      {parent === undefined || next.kind === "doc" ? (
        // A channel's name may be long: it gives way, up to half the line, so the count and the arrow stay in view.
        <RefStub text={next.target} cut className="max-w-1/2" />
      ) : (
        <span className="shrink-0 font-mono text-ink-500 tabular-nums dark:text-ink-400">#{next.seq}</span>
      )}
      <span className="min-w-0 flex-1 truncate">{oneLineTopic(next.topic) ?? next.latest?.text}</span>
      <UnreadBadge unread={{ count: next.unread, capped: next.capped, mentioned: next.mentioned }} unit="new" />
    </NextLink>
  );
}
