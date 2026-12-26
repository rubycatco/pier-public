/**
 * A reference drawn like a ticket: a mark, a dashed tear and the number (T-1755). A Task's mark is how it stands now,
 * a Doc's is a page, a direct message's is the other one's portrait, and a channel's is its own `#`.
 */

import { createContext, useCallback, useContext, useEffect, useRef, useSyncExternalStore, type ReactNode } from "react";

import { parseRef } from "@pier/shared/protocol";
import { ALERT_TEXT, Icon, LINK, REF_STUB, YouDot } from "@pier/design/bits";
import type { IconName } from "@pier/design/icons";

import type { RefMark, RefMarks } from "../tasks/refMarks.ts";
import type { ShortLineMark } from "../tasks/shortLine.ts";
import { Avatar } from "./Avatar.tsx";
import { SessionContext } from "./session.ts";
import { PlaceLink } from "./TaskLink.tsx";
import { WhoFace } from "./Who.tsx";

export const RefMarksContext = createContext<RefMarks | undefined>(undefined);

export const TASK_MARK: Record<Exclude<ShortLineMark, "you" | null>, IconName> = {
  working: "working", done: "settled", canceled: "close",
  nobody: "warning", stuck: "clock", failed: "close", later: "clock", pr: "pr", waiting: "waiting",
};

/** How a Task stands, as the mark of its stub: the same in a channel's rows and in a line of text. A plain one has no tick, which would read as done. */
export function TaskMark({ mark, tone, quiet = false }: RefMark & { readonly quiet?: boolean }) {
  if (mark === "you") return <YouDot />;
  if (quiet && tone === "closed") return <Icon name={mark === "done" ? "check" : "close"} monochrome className="size-3.5 text-ink-400" />;
  const color = mark === "working" ? "text-working" : mark === "done" ? "text-emerald-700 dark:text-emerald-300" : tone === "stuck" ? ALERT_TEXT : "";
  return <Icon name={mark === null ? "board" : TASK_MARK[mark]} monochrome className={`size-3.5 ${color}`} />;
}

/** The mark of a Task named in a text. It is a plain Task until its status is known, in the same width. */
function LiveTaskMark({ taskRef }: { readonly taskRef: string }) {
  const marks = useContext(RefMarksContext);
  const place = useRef<HTMLSpanElement>(null);
  const state = useSyncExternalStore(
    useCallback((listener) => marks?.subscribe(taskRef, listener) ?? (() => undefined), [marks, taskRef]),
    () => marks?.markOf(taskRef),
    () => undefined,
  );
  useEffect(() => marks?.watch(place.current!, taskRef), [marks, taskRef]);
  return <span ref={place} data-ref-mark={state?.mark ?? ""}><TaskMark mark={state?.mark ?? null} tone={state?.tone ?? "plain"} quiet /></span>;
}

function Face({ handle }: { readonly handle: string }) {
  return useContext(SessionContext) === undefined ? <Avatar handle={handle} agent={false} size="icon-sm" /> : <WhoFace handle={handle} />;
}

/** In the text for copying and for a screen reader, and not drawn. */
const Unseen = ({ children }: { readonly children: string }) => <span className="text-[0px]">{children}</span>;

/** A longer one may break across two lines, after its mark and first letters. */
const ONE_LINE = 20;
/** As long as `T-1234:567`. One that is longer may break in a table, whose columns would otherwise run off the page. */
const ONE_CELL = 10;
const KEPT = "whitespace-nowrap [overflow-wrap:normal]";

/**
 * The mark and the words of the reference `text`, to go in an element with `REF_STUB`. What is copied is `text`.
 * `still` leaves out how a Task stands, where the row says it already.
 */
export function RefParts({ text, viewer, still = false }: {
  readonly text: string;
  readonly viewer?: string | undefined;
  readonly still?: boolean | undefined;
}) {
  const [name = text] = /^[TD]-\d+/.exec(text) ?? [];
  const ref = parseRef(name);
  if (ref === undefined) return text;
  let mark: ReactNode;
  // What is drawn is `label` and `after`. Only the name of a direct message has words left out around it.
  let [left, label, between, after] = ["", name, "", text.slice(name.length)];
  if (ref.kind === "channel") {
    mark = <span data-ref-mark="#">#</span>;
    label = name.slice(1);
  } else if (ref.kind !== "dm") {
    mark = ref.kind === "task" && !still ? <LiveTaskMark taskRef={`T-${ref.number}`} />
      : <span data-ref-mark=""><Icon name={ref.kind === "task" ? "board" : "docs"} monochrome className="size-3.5" /></span>;
  } else {
    const { first, second } = ref;
    const mine = viewer?.trim().toLowerCase();
    const other = mine === first ? second : mine === second ? first : undefined;
    mark = <span data-ref-mark=""><Face handle={other ?? first} /></span>;
    if (other !== undefined) {
      [left, label, between] = other === second ? [`dm:${first}+`, second, ""] : ["dm:", first, `+${second}`];
      after = text.slice(`dm:${first}+${second}`.length);
    }
  }
  const start = <>{mark}{left && <Unseen>{left}</Unseen>}</>;
  const rest = <>{between && <Unseen>{between}</Unseen>}{after}</>;
  const { length } = label + after;
  if (length <= ONE_CELL) return <span className={KEPT}>{start}{label}{rest}</span>;
  // The mark stays with the number, or with a name up to its first hyphen, where a line breaks by itself.
  const head = name === text ? label.slice(0, ONE_CELL).indexOf("-") + 1 || 4 : label.length;
  const parts = <><span className={KEPT}>{start}{label.slice(0, head)}</span>{label.slice(head)}{rest}</>;
  return length <= ONE_LINE ? <span className={`${KEPT} [:is(td,th)_&]:whitespace-normal`}>{parts}</span> : parts;
}

/** The number of a row that is about that Task or Doc: quieter than its title. */
const REF_STILL = "ref-stub ref-still text-ink-600 dark:text-ink-300";

/**
 * A reference in a row of a list, or a link to one with `href`. Rows say how a Task stands beside it, so its mark is a
 * plain Task there; `live` gives it the mark it has in a text. Any other target, such as `@handle`, stays words.
 */
export function RefStub({ text, live = false, cut = false, href, title, className = "", onFollow }: {
  readonly text: string;
  readonly live?: boolean | undefined;
  /** Gives way in a row that is too narrow, as a long channel name may be. */
  readonly cut?: boolean | undefined;
  readonly href?: string | undefined;
  readonly title?: string | undefined;
  readonly className?: string | undefined;
  /** Runs as the link is followed, such as to close the dialog it is in. */
  readonly onFollow?: (() => void) | undefined;
}) {
  const { me } = useContext(SessionContext) ?? {};
  if (parseRef(text) === undefined) {
    return href === undefined ? <span className={`font-mono text-[11px] ${className}`}>{text}</span> : <PlaceLink href={href} title={title} onClick={onFollow} className={`${LINK} ${className}`}>{text}</PlaceLink>;
  }
  const parts = <RefParts text={text} viewer={me?.handle} still={!live} />;
  return (
    <span className={`${cut ? "-my-0.5 min-w-0 truncate py-0.5" : "max-w-full shrink-0 wrap-break-word"} text-sm leading-4 font-normal ${className}`}>
      {href === undefined ? <span className={live ? REF_STUB : REF_STILL}>{parts}</span> : <PlaceLink href={href} title={title} onClick={onFollow} data-pier-ref={text} className={REF_STUB}>{parts}</PlaceLink>}
    </span>
  );
}
