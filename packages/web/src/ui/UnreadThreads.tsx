import { Menu } from "@base-ui/react/menu";
import { useContext, useRef } from "react";

import type { ThreadWorkingSummary } from "../messages/threadSignals.ts";
import {
  describeUnreadThread,
  summarizeUnreadThreads,
  type ReadThroughStep,
  type UnreadThread,
} from "../messages/unreadThreadQueue.ts";
import { currentPushedFrom } from "../backTo.ts";
import { unreadThreadHref } from "../messages/threadInbox.ts";
import { oneLineTopic } from "../messages/threadTopic.ts";
import { ALL_THREADS_HASH, hashForTarget, isPlainLeftClick, navigateHash, placeFromHash, THREADS_HASH } from "../routes.ts";
import { Icon, QUIET_BUTTON, UnreadBadge, Working } from "./bits.tsx";
import { POP, SURFACE } from "./kit.tsx";
import { PaneContext } from "./PaneContext.ts";

/**
 * The channel top bar's unread threads (T-1193): how many, and on a press the list of them in the order to read them,
 * each with what it is about, its newest message and how much is new. Choosing one opens it beside the channel.
 */
export function UnreadThreadsMenu({
  parent,
  queue,
  working,
  onOpen,
}: {
  readonly parent: string;
  readonly queue: readonly UnreadThread[];
  /** Agents at work in this conversation's threads, by the `conv_seq` each is under. */
  readonly working: ReadonlyMap<number, ThreadWorkingSummary>;
  onOpen(seq: number, opener: HTMLElement | null): void;
}) {
  const trigger = useRef<HTMLButtonElement | null>(null);
  const summary = summarizeUnreadThreads(queue, parent);
  if (summary === undefined) return null;
  return (
    <Menu.Root>
      <Menu.Trigger
        ref={trigger}
        data-header-unread-threads={summary.count}
        aria-label={summary.label}
        title={summary.label}
        className={`${QUIET_BUTTON} shrink-0`}
      >
        <Icon name="thread" className="size-3.5" />
        <span className="max-sm:hidden">Threads</span>
        <UnreadBadge unread={{ count: summary.count, capped: false, mentioned: summary.mentioned }} />
        <Icon name="chevronDown" className="size-3.5 text-ink-400 max-sm:hidden" />
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Positioner className="z-50 outline-none" sideOffset={4} align="end">
          <Menu.Popup data-unread-threads-list className={`${SURFACE} ${POP} w-[min(26rem,calc(100vw-1rem))] p-1`}>
            <p className="flex items-baseline gap-2 px-2.5 pt-1.5 pb-1 text-xs text-ink-500 dark:text-ink-400">
              <span className="font-semibold text-ink-700 dark:text-ink-200">Unread threads in {parent}</span>
              {summary.mentioned && <span className="ml-auto">Mentions first</span>}
            </p>
            <div className="max-h-[min(24rem,calc(var(--app-height,100dvh)-8rem))] overflow-y-auto overscroll-contain">
              {queue.map((thread) => (
                <Menu.Item
                  key={thread.seq}
                  data-unread-thread-row={thread.seq}
                  aria-label={describeUnreadThread(thread)}
                  onClick={() => onOpen(thread.seq, trigger.current)}
                  className="flex cursor-default items-start gap-2.5 rounded-lg px-2.5 py-2 outline-none select-none data-highlighted:bg-ink-100 dark:data-highlighted:bg-ink-700"
                >
                  <span className="mt-px w-7 shrink-0 font-mono text-xs leading-5 text-ink-500 tabular-nums dark:text-ink-400">
                    #{thread.seq}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="flex min-w-0 items-center gap-2">
                      <span className="min-w-0 flex-1 truncate text-[13px] leading-5 font-medium text-ink-900 dark:text-ink-100">
                        {thread.topic ?? thread.latest?.text ?? thread.target}
                      </span>
                      {working.has(thread.seq) && <Working label={working.get(thread.seq)!.label} />}
                      <UnreadBadge unread={{ count: thread.unread, capped: thread.capped, mentioned: thread.mentioned }} unit="new" />
                    </span>
                    {thread.latest !== undefined && (
                      <span className="mt-0.5 block truncate text-xs leading-4 text-ink-500 dark:text-ink-400">
                        <span className="font-medium text-ink-600 dark:text-ink-300">{thread.latest.sender}</span>: {thread.latest.text}
                      </span>
                    )}
                  </span>
                </Menu.Item>
              ))}
            </div>
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );
}

/**
 * Whether the thread on screen was opened from the Threads page (T-1213): beside it on a wide screen, or as a page of
 * its own on a phone, whose back control returns there. Its foot then offers the next unread thread anywhere.
 */
export function useOpenedFromThreads(): boolean {
  const pane = useContext(PaneContext);
  const base = pane === null ? undefined : placeFromHash(pane.base);
  const from = currentPushedFrom();
  // Either of its views (T-1241).
  return (base?.kind === "activity" && base.threads === true) || from === THREADS_HASH || from === ALL_THREADS_HASH;
}

/**
 * The foot of a thread opened unread (T-1193): the next unread thread of the same channel (`parent`), or of any when
 * it was opened from the Threads page (`parent` undefined, T-1213); after the last, that none is left. It takes the
 * open thread's place, so one close (or back) goes where the first was opened from however many were read (T-1193:10).
 */
export function NextUnreadThread({ parent, step }: { readonly parent: string | undefined; readonly step: ReadThroughStep | undefined }) {
  const pane = useContext(PaneContext);
  if (step === undefined) return null;
  if (step.kind === "done") {
    return (
      <p
        role="status"
        data-unread-threads-done
        className="flex min-w-0 items-center gap-2 border-t border-ink-200 px-4 py-1.5 text-xs text-ink-600 dark:border-ink-800 dark:text-ink-300"
      >
        <Icon name="check" className="size-3.5 text-emerald-600 dark:text-emerald-400" />
        <span className="truncate">{parent === undefined ? "No more unread threads" : `No more unread threads in ${parent}`}</span>
      </p>
    );
  }
  const { next, left } = step;
  const label = `Next unread thread, ${left === 1 ? "the last one" : `${left} left`}: ${describeUnreadThread(next)}`;
  // From the Threads page, where its row there would open it (T-1213); in a channel, as before.
  const href = parent === undefined ? unreadThreadHref(next.target, next.needsMeSeq) : hashForTarget(next.target);
  // Beside a list the pane moves on in place; a thread opened as a page from Threads is replaced, keeping its way back.
  const besidePage = pane !== null && (parent !== undefined || placeFromHash(pane.base)?.kind === "activity");
  return (
    <a
      href={href}
      data-next-unread-thread={next.seq}
      aria-label={label}
      title={label}
      onClick={(event) => {
        if (!isPlainLeftClick(event)) return;
        if (besidePage) {
          event.preventDefault();
          pane.step(href);
        } else if (parent === undefined) {
          event.preventDefault();
          navigateHash(href, "replace", history.state);
        }
      }}
      className="flex min-w-0 items-center gap-2 border-t border-ink-200 px-4 py-1.5 text-xs text-ink-600 no-underline transition-colors hover:bg-ink-100/70 dark:border-ink-800 dark:text-ink-300 dark:hover:bg-ink-800/60"
    >
      <span className="shrink-0 font-medium text-ink-800 dark:text-ink-100">Next unread</span>
      {parent === undefined ? (
        // A channel's name may be long: it gives way, up to half the line, so the count and the arrow stay in view.
        <span className="max-w-1/2 min-w-0 truncate font-mono text-ink-500 tabular-nums dark:text-ink-400">{next.target}</span>
      ) : (
        <span className="shrink-0 font-mono text-ink-500 tabular-nums dark:text-ink-400">#{next.seq}</span>
      )}
      <span className="min-w-0 flex-1 truncate">{oneLineTopic(next.topic) ?? next.latest?.text}</span>
      <UnreadBadge unread={{ count: next.unread, capped: next.capped, mentioned: next.mentioned }} unit="new" />
      <span className="shrink-0 text-ink-500 tabular-nums dark:text-ink-400">{left === 1 ? "last" : `${left} left`}</span>
      <Icon name="next" className="size-3.5 shrink-0 text-ink-400" />
    </a>
  );
}
