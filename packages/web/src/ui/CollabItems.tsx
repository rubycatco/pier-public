import type { CollabItemDto, CollabKind } from "@pier/shared/protocol";

import { withMessage } from "../routeHash.ts";
import { hashForTarget, hashForTaskView } from "../routes.ts";
import { formatSpan } from "../tasks/flow.ts";
import { ALERT, CHIP, formatTime, LINK, TONE } from "./bits.tsx";
import { messageOf, useCollabItems, useDisplayTimeZone } from "./session.ts";

export const KIND_LABEL: Record<CollabKind, string> = { mention: "@", dm: "DM", task: "Task", ask: "Ask" };
export const KIND_TONE: Record<CollabKind, string> = { mention: TONE.neutral, dm: TONE.neutral, task: TONE.sea, ask: TONE.amber };

/**
 * Each time `from` reached `to` over the span a collab read covered (T-251), the newest first, each linking to its
 * message. Pass that read's own `since` and `until`, so the list says the same as its counts however long the page stays open.
 */
export function CollabItemList({
  since,
  until,
  from,
  to,
  kind,
}: {
  readonly since: string;
  readonly until: string;
  readonly from: string;
  readonly to: string;
  /** Only this kind, when given. */
  readonly kind?: CollabKind | undefined;
}) {
  const items = useCollabItems({ since, until, from, to });
  if (items.data === undefined) {
    return items.error === null ? (
      <p className="mt-2 text-sm text-ink-500">Loading…</p>
    ) : (
      <p role="alert" className={`mt-2 ${ALERT}`}>
        {messageOf(items.error)}
      </p>
    );
  }
  const shown = kind === undefined ? items.data.items : items.data.items.filter((item) => item.kind === kind);
  return (
    <>
      {items.data.total > items.data.items.length && (
        <p className="mt-2 text-xs text-ink-500 dark:text-ink-400">
          {kind === undefined
            ? `Showing the latest ${items.data.items.length} of ${items.data.total}.`
            : `Only the latest ${items.data.items.length} of ${items.data.total} were looked through.`}
        </p>
      )}
      <ol className="mt-3 divide-y divide-ink-100 dark:divide-ink-800">
        {shown.map((item) => (
          <CollabItem key={`${item.target} ${item.seq} ${item.kind}`} item={item} until={until} />
        ))}
      </ol>
    </>
  );
}

function CollabItem({ item, until }: { readonly item: CollabItemDto; readonly until: string }) {
  const { effective: timeZone } = useDisplayTimeZone();
  return (
    <li className="py-3 text-xs wrap-anywhere">
      <p className="flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5">
        <span className={`${CHIP} ${KIND_TONE[item.kind]}`}>{KIND_LABEL[item.kind]}</span>
        <a href={withMessage(hashForTarget(item.target), item.seq)} className={`font-mono ${LINK}`}>
          {item.ref}
        </a>
        <span className="text-ink-500 tabular-nums dark:text-ink-400">{formatTime(item.at, new Date(until), timeZone)}</span>
        {item.waited_ms !== null && (
          <span className={item.open ? `${CHIP} ${TONE.amber}` : "text-ink-500 dark:text-ink-400"}>
            {item.open ? `still waiting · ${formatSpan(item.waited_ms)}` : `waited ${formatSpan(item.waited_ms)}`}
          </span>
        )}
        {item.kind === "ask" && item.task !== null && (
          <a href={hashForTaskView(item.task, "links")} className={LINK}>
            Flow
          </a>
        )}
      </p>
      <p className="mt-1.5 line-clamp-2 text-sm leading-5 wrap-anywhere text-ink-700 dark:text-ink-200">{item.excerpt}</p>
    </li>
  );
}
