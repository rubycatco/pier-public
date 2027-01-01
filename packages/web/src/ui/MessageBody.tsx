import { useEffect, useLayoutEffect, useMemo, useRef, useState, type FocusEvent, type RefObject } from "react";

import type { CodeFold } from "../messages/CodeBlock.tsx";
import { Markdown, type MarkdownMentionOptions } from "../messages/Markdown.tsx";
import { messageTldr } from "../messages/tldrFold.ts";
import { columnDate, formatFullDateTime, messageTimeParts } from "../time.ts";
import { FoldToggle, keepReadingPlace, type PendingFold } from "./FoldToggle.tsx";

/** Keep the precise timestamp available on hover. Use the shorter date only for compact activity rows. */
export function MessageTime({ at, linked, mentionsMe, compact }: {
  readonly at: string;
  readonly linked?: boolean;
  readonly mentionsMe?: boolean;
  readonly compact?: boolean;
}) {
  const { date, clock } = messageTimeParts(at);
  return (
    <time
      dateTime={at}
      title={linked ? undefined : formatFullDateTime(at)}
      className={`font-mono text-[11px] leading-4 tabular-nums ${mentionsMe ? "font-semibold text-you" : "font-normal text-ink-500 dark:text-ink-400"}`}
    >
      {date !== undefined && <>{compact ? columnDate(at) : date} · </>}
      {clock}
    </time>
  );
}

/** At the end of an activity row, alongside its description. */
export function RowTime({ at }: { readonly at: string }) {
  return (
    <span className="ml-auto shrink-0 whitespace-nowrap">
      <MessageTime at={at} compact />
    </span>
  );
}

/** Natural height threshold above which a top-level channel message collapses behind a gradient fade. */
export const LONG_MESSAGE_COLLAPSE_THRESHOLD_PX = 420;
/** Clamped preview height for a collapsed top-level channel message. */
export const LONG_MESSAGE_CLAMP_HEIGHT_PX = 300;
/** Height of the bottom fade mask (`3.5rem`) on a collapsed top-level channel message. */
const LONG_MESSAGE_FADE_PX = 56;

/**
 * A message that starts with a TL;DR highlights it everywhere. Only very long messages fold to that line.
 * For messages without a TL;DR, in a channel's top-level stream
 * (`collapsible === true`), messages taller than `LONG_MESSAGE_COLLAPSE_THRESHOLD_PX` collapse behind a soft bottom
 * alpha mask; threads, Tasks, and DMs render them in full. Both use the same `Show full message` / `Show less`
 * control. A message someone was sent to (`located`) opens.
 *
 * A long block of code in the message folds on its own (T-321), and opening it is the reader asking to read it: the
 * message is not clamped again for the height the open block adds, and opens if it was clamped.
 */
export function CollapsibleMessageBody({
  text,
  asWritten = false,
  mentions,
  collapsible,
  located = false,
  rowRef,
  onUserResize,
}: {
  readonly text: string;
  /** A request for the owner's approval, or a decision on one: every word shows, as it was written. */
  readonly asWritten?: boolean;
  readonly mentions: MarkdownMentionOptions | undefined;
  readonly collapsible: boolean;
  readonly located?: boolean;
  readonly rowRef: RefObject<HTMLLIElement | null>;
  readonly onUserResize?: (() => void) | undefined;
}) {
  const clampRef = useRef<HTMLDivElement>(null);
  const innerRef = useRef<HTMLDivElement>(null);
  const pendingToggleRef = useRef<PendingFold | undefined>(undefined);
  const tldr = useMemo(() => (asWritten ? undefined : messageTldr(text)), [asWritten, text]);
  const [tall, setTall] = useState(false);
  const [expanded, setExpanded] = useState(located);

  useEffect(() => {
    if (located) setExpanded(true);
  }, [located]);

  useLayoutEffect(() => {
    if (!collapsible || tldr !== undefined) {
      setTall(false);
      return;
    }
    const element = innerRef.current;
    if (element === null) return;
    const sync = (): void => {
      // While a block of code is open, the message is as tall as the reader asked it to be.
      if (element.querySelector('[data-code-fold="expanded"]') !== null) return;
      setTall(element.offsetHeight > LONG_MESSAGE_COLLAPSE_THRESHOLD_PX);
    };
    sync();
    const observer = new ResizeObserver(sync);
    observer.observe(element);
    return () => observer.disconnect();
  }, [collapsible, text, tldr]);

  useLayoutEffect(() => {
    const pending = pendingToggleRef.current;
    if (pending === undefined) return;
    pendingToggleRef.current = undefined;

    if (clampRef.current !== null) clampRef.current.scrollTop = 0;
    keepReadingPlace(rowRef.current, pending);

    // Update `place` and `useStayAtEnd` synchronously before `ResizeObserver` runs so expanding the
    // bottom message preserves the reader's position in the preview instead of jumping to `scrollHeight`.
    onUserResize?.();
  }, [expanded, onUserResize, rowRef]);

  const toggle = (): void => {
    if (expanded) {
      pendingToggleRef.current = { kind: "collapse" };
      setExpanded(false);
    } else {
      pendingToggleRef.current = {
        kind: "expand",
        topBefore: rowRef.current?.getBoundingClientRect().top,
      };
      setExpanded(true);
    }
  };

  const codeFold = useMemo<CodeFold>(
    () => ({
      willToggle: (opened) => {
        if (opened) setExpanded(true);
      },
      toggled: onUserResize,
    }),
    [onUserResize],
  );

  if (tldr?.preview !== undefined) {
    return (
      <div>
        <div data-message-body-tldr={expanded ? "expanded" : "folded"} className="message-prose">
          <Markdown chat text={expanded ? text : tldr.preview} tldr mentions={mentions} codeFold={codeFold} />
        </div>
        <FoldToggle expanded={expanded} onClick={toggle} />
      </div>
    );
  }

  if (!collapsible || tldr !== undefined) {
    return (
      <div className="message-prose">
        <Markdown chat text={text} asWritten={asWritten} tldr={tldr !== undefined} mentions={mentions} codeFold={codeFold} />
      </div>
    );
  }

  const clamped = tall && !expanded;

  const handleClampedFocus = (event: FocusEvent<HTMLDivElement>): void => {
    const wrapper = clampRef.current;
    const inner = innerRef.current;
    const target = event.target;
    if (wrapper === null || inner === null || !(target instanceof HTMLElement) || target === wrapper) return;
    const naturalBottom = target.getBoundingClientRect().bottom - inner.getBoundingClientRect().top;
    if (wrapper.scrollTop > 0 || naturalBottom > LONG_MESSAGE_CLAMP_HEIGHT_PX - LONG_MESSAGE_FADE_PX) {
      wrapper.scrollTop = 0;
      pendingToggleRef.current = {
        kind: "expand-focus",
        topBefore: rowRef.current?.getBoundingClientRect().top,
        focused: target,
      };
      setExpanded(true);
    }
  };

  return (
    <div>
      <div
        ref={clampRef}
        data-message-body-clamp={clamped ? "collapsed" : tall ? "expanded" : undefined}
        onFocusCapture={clamped ? handleClampedFocus : undefined}
        style={clamped ? { maxHeight: `${LONG_MESSAGE_CLAMP_HEIGHT_PX}px` } : undefined}
        className={
          clamped
            ? "overflow-hidden [mask-image:linear-gradient(to_bottom,#000_calc(100%-3.5rem),transparent)] [-webkit-mask-image:linear-gradient(to_bottom,#000_calc(100%-3.5rem),transparent)]"
            : undefined
        }
      >
        <div ref={innerRef} className="message-prose">
          <Markdown chat text={text} asWritten={asWritten} mentions={mentions} codeFold={codeFold} />
        </div>
      </div>
      {tall && <FoldToggle expanded={expanded} onClick={toggle} />}
    </div>
  );
}
