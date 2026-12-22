import { createContext, Fragment, useContext, useId, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";

import type { MessageDto, TaskWaitingQuestion } from "@pier/shared/protocol";

import { groupedRemovals, groupedTaskUpdates, type ActivityEntry, type ProjectionEntry } from "../messages/activity.ts";
import { releaseLabel } from "../tasks/mergedPrs.ts";
import { Markdown } from "../messages/Markdown.tsx";
import type { PrState } from "../messages/prEvents.ts";
import { releaseCount, type ReleaseAnnouncement } from "../messages/releaseAnnouncement.ts";
import { projectionLabel, showsLiveStatus } from "../messages/taskCard.ts";
import { repeatsPinnedRequest, requestSettled, roughSpan, type Handoff, type HandoffEnd } from "../messages/handoff.ts";
import type { QuestionAnswer, TaskWait } from "../messages/taskWait.ts";
import { statusLabel } from "../tasks/board.ts";
import { formatFullDateTime } from "../time.ts";
import { Icon, PierMark } from "./bits.tsx";
import { TaskStatusText } from "./TaskStatusText.tsx";
import { keepReadingPlace, type PendingFold } from "./FoldToggle.tsx";
import { CollapsibleMessageBody, MessageTime } from "./MessageBody.tsx";
import { TaskLink } from "./TaskLink.tsx";
import { Who, WhoText } from "./Who.tsx";

/** A reader opening a report at the bottom wants to read from its start, even if it is taller than the screen. */
export function useActivityFold(onResize: () => void, initiallyExpanded = false, reveal?: number) {
  const [open, setOpen] = useState(initiallyExpanded);
  // Each link opens its target once. A reader can fold it again until another link asks for it.
  const [foldedAfter, setFoldedAfter] = useState<number>();
  const expanded = open || (reveal !== undefined && foldedAfter !== reveal);
  const anchor = useRef<HTMLLIElement>(null);
  const pending = useRef<PendingFold | undefined>(undefined);
  useLayoutEffect(() => {
    if (pending.current === undefined) return;
    keepReadingPlace(anchor.current, pending.current);
    pending.current = undefined;
    onResize();
  }, [expanded, onResize]);
  const toggle = () => {
    pending.current = expanded ? { kind: "collapse" } : { kind: "expand", topBefore: anchor.current?.getBoundingClientRect().top };
    if (expanded) setFoldedAfter(reveal);
    setOpen(!expanded);
  };
  return { expanded, toggle, anchor };
}

const REF_TEXT = "font-mono text-xs font-medium text-ink-700 tabular-nums dark:text-ink-200";
const DONE_TEXT = "text-emerald-800 dark:text-emerald-300";
const QUIET_TEXT = "text-ink-600 dark:text-ink-300";

/** The timeline looks up the titles; the event always supplies the original PR numbers. */
function ReleaseTasks({ tasks }: Pick<ReleaseAnnouncement, "tasks">) {
  return (
    <div className="grid grid-cols-[fit-content(26%)_minmax(0,1fr)] gap-x-3 @md:grid-cols-[fit-content(20%)_fit-content(25%)_minmax(0,1fr)]">
      {tasks.map((task) => {
        const title = task.title;
        return (
          <TaskLink
            key={task.ref}
            taskRef={task.ref}
            title={title}
            className="col-span-full grid min-h-12 grid-cols-subgrid items-center rounded py-1 leading-4 wrap-anywhere hover:bg-ink-100 @md:min-h-6 @md:py-0.5 @md:pointer-coarse:min-h-11 dark:hover:bg-ink-800"
          >
            <span className={`${REF_TEXT} underline decoration-ink-300 underline-offset-2 dark:decoration-ink-500`}>{task.ref}</span>
            <span className="tabular-nums @max-md:col-start-1 @max-md:row-start-2">{task.prs}</span>
            <span className="line-clamp-2 text-[13px] leading-5 text-ink-800 @max-md:row-span-2 @max-md:row-start-1 @md:line-clamp-1 dark:text-ink-100">{title}</span>
          </TaskLink>
        );
      })}
    </div>
  );
}

/**
 * The first Task's title on one line, how many more Tasks the release brought here, and the fold's chevron.
 * It takes the room the build and time leave, and moves under them rather than overflowing a narrow row.
 */
function ReleaseTitles({ titles, expanded }: { readonly titles: readonly string[]; readonly expanded: boolean }) {
  return (
    <span className="flex min-w-0 flex-[1_1_5rem] items-center gap-1.5">
      {titles.length > 0 && !expanded && (
        <>
          <span className="min-w-0 truncate text-ink-600 dark:text-ink-300">{titles[0]}</span>
          {titles.length > 1 && <span className="shrink-0 tabular-nums">+{titles.length - 1}</span>}
        </>
      )}
      <Icon name="chevronDown" className={`size-3 shrink-0 ${expanded ? "rotate-180" : ""}`} />
    </span>
  );
}

/** Each build keeps its own time, unread boundary and message actions. Only its list of Tasks folds. */
export function ReleaseRow({
  release,
  message,
  coarsePointer,
  onUserBodyResize,
  menu,
}: {
  readonly release: ReleaseAnnouncement;
  readonly message: MessageDto;
  readonly coarsePointer: boolean;
  readonly onUserBodyResize: () => void;
  readonly menu: ReactNode;
}) {
  const { anchor, expanded, toggle } = useActivityFold(onUserBodyResize);
  // Leave room for the jump button when revealing an older build near the composer.
  useLayoutEffect(() => {
    if (expanded) anchor.current?.scrollIntoView({ block: "nearest" });
  }, [anchor, expanded]);

  const count = releaseCount(release);
  const said = release.repo === undefined ? `Pier server released ${release.version}` : `Pier server saw ${release.repo} live at ${release.version}`;
  const titles = release.tasks.map((task) => task.title).filter((title) => title !== undefined);
  return (
    <li
      ref={anchor}
      data-conv-seq={message.conv_seq}
      data-release
      className="group scroll-mb-11 px-3 text-[11px] text-ink-500 sm:px-4 dark:text-ink-400"
    >
      <div className="flex items-center gap-2">
        <button
          type="button"
          aria-expanded={expanded}
          aria-label={`${said} with ${count} at ${formatFullDateTime(message.created_at)}. ${expanded ? "Hide" : "Show"} Tasks.`}
          onClick={toggle}
          className="@container flex min-h-6 min-w-0 max-w-[55rem] flex-1 items-center gap-2.5 rounded text-left hover:bg-ink-100 hover:text-ink-800 sm:gap-3 pointer-fine:min-h-5 dark:hover:bg-ink-800 dark:hover:text-ink-100"
        >
          <span data-release-sender className="flex w-9 shrink-0 justify-center">
            <PierMark className="size-3.5 opacity-70" />
          </span>
          {/* A phone keeps the mark, the build, the first title and the time: the count and the full list are a tap away. */}
          <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2">
            <span data-release-sender className="hidden font-medium @md:inline">{release.repo === undefined ? "Pier server release" : "Live"}</span>
            {/* Another repository's name goes with its commit, so that it is seen under a run of rows and on a phone;
                its environment, always the same one, only where there is room. */}
            {release.repo === undefined ? (
              <span className="min-w-0 font-mono wrap-anywhere">{release.version}</span>
            ) : (
              <span className="min-w-0 font-mono wrap-anywhere">
                {release.repo} {release.version.split(" ")[0]}
                <span className="hidden @md:inline"> {release.version.split(" ").slice(1).join(" ")}</span>
              </span>
            )}
            <span className="hidden whitespace-nowrap tabular-nums @md:inline">{count}</span>
            <ReleaseTitles titles={titles} expanded={expanded} />
            <span className="ml-auto whitespace-nowrap pl-1"><MessageTime at={message.created_at} /></span>
          </span>
        </button>
        {!coarsePointer && menu}
      </div>
      {expanded && (
        <div className="flex items-start gap-2.5 py-1 text-xs sm:gap-3">
          <span className="flex w-9 shrink-0 justify-center">{coarsePointer && menu}</span>
          <div className="@container min-w-0 flex-1">
            <ReleaseTasks tasks={release.tasks} />
          </div>
        </div>
      )}
    </li>
  );
}

function Outcome({ label, done, release }: {
  readonly label: string;
  readonly done: boolean;
  readonly release?: string | undefined;
}) {
  return (
    <span className={`min-w-0 text-xs font-semibold break-words ${done ? DONE_TEXT : QUIET_TEXT}`}>
      {label}
      {release !== undefined && <span className={release === "Live" ? "" : QUIET_TEXT}> · {release}</span>}
    </span>
  );
}

/** The event is historical. A different current status belongs beside it, never in place of it. */
export function TaskUpdate({
  entry,
  expanded,
  toggle,
}: {
  readonly entry: ProjectionEntry;
  readonly expanded: boolean;
  readonly toggle: () => void;
}) {
  const { message, parsed, liveTask, superseded } = entry;
  const previewId = useId();
  const { ref, projectedStatus, detail } = parsed;
  const now = showsLiveStatus(projectedStatus, liveTask?.status, superseded);
  const done = projectedStatus === "done" && !superseded && !now;
  const closed = projectedStatus === "done" || projectedStatus === "canceled";
  const preview = !superseded && projectedStatus !== "waiting" ? parsed.preview : undefined;
  const label = projectionLabel(parsed);
  return (
    <>
      <span aria-hidden="true" className="flex w-9 shrink-0 justify-center">
        {done ? (
          <span className={`grid size-5 place-items-center rounded-full bg-emerald-100 dark:bg-emerald-900/60 ${DONE_TEXT}`}>
            <Icon name="check" className="size-3.5" />
          </span>
        ) : (
          <Icon name={projectedStatus === "canceled" ? "close" : "task"} className="mt-0.5 size-4 text-ink-400" />
        )}
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-xs leading-5 break-words">
          {ref !== undefined && (
            <TaskLink taskRef={ref} data-pier-ref={ref} className={`${REF_TEXT} hover:underline`}>{ref}</TaskLink>
          )}
          {label !== undefined && <Outcome label={label} done={done} release={done ? releaseLabel(liveTask) : undefined} />}
          {now && liveTask !== undefined && <span className={QUIET_TEXT}>Now: <WhoText text={statusLabel(liveTask)} /></span>}
          {(detail === undefined || expanded) && <Who handle={message.sender_handle} className={QUIET_TEXT} />}
          {entry.createdAt !== undefined && (
            <span title={`Created ${formatFullDateTime(entry.createdAt)}`} className={`text-[11px] ${QUIET_TEXT}`}>
              {roughSpan(entry.createdAt, message.created_at)} after it was created
            </span>
          )}
          <span className="ml-auto whitespace-nowrap"><MessageTime at={message.created_at} /></span>
        </div>
        <p className={`text-balance break-words ${closed && !superseded ? "text-sm font-semibold text-ink-900 dark:text-ink-100" : `text-[13px] ${QUIET_TEXT}`}`}>
          {parsed.title ?? parsed.headline}
        </p>
        {detail !== undefined && (
          <button
            type="button"
            aria-expanded={expanded}
            aria-label={`${expanded ? "Hide" : "Show"} details for ${ref ?? "this update"}`}
            aria-describedby={!expanded && preview ? previewId : undefined}
            onClick={toggle}
            className={`flex w-full cursor-pointer items-center gap-2 rounded py-0.5 text-left text-[13px] hover:text-ink-900 dark:hover:text-white ${QUIET_TEXT}`}
          >
            {/* WebKit does not reliably truncate text directly on a button. */}
            <span id={previewId} className="min-w-0 truncate">{expanded ? "Show less" : (preview ?? "Details")}</span>
            <Icon name="chevronDown" className={`size-3.5 ${expanded ? "rotate-180" : ""}`} />
          </button>
        )}
        {expanded && detail !== undefined && (
          <div className="mt-1 min-w-0 break-words text-sm text-ink-900 dark:text-ink-100">
            <Markdown text={detail} />
            {parsed.where !== undefined && <p className={`mt-1 text-xs ${QUIET_TEXT}`}>{parsed.where}</p>}
          </div>
        )}
      </div>
    </>
  );
}

/** A settled channel event keeps its time and a full-width button for the underlying record. */
export function ChannelActivityButton({ icon, at, expanded, toggle, children }: {
  readonly icon: "members" | "clock";
  readonly at: string;
  readonly expanded: boolean;
  readonly toggle: () => void;
  readonly children: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-expanded={expanded}
      onClick={toggle}
      data-channel-activity={icon}
      className="flex min-h-7 w-full cursor-pointer items-center gap-2 rounded-md py-1 text-left text-[13px] leading-5 text-ink-500 hover:bg-ink-100 max-[360px]:gap-1 max-[360px]:text-xs sm:gap-3 pointer-coarse:min-h-11 dark:text-ink-400 dark:hover:bg-ink-800"
    >
      <span className="flex w-7 shrink-0 justify-center min-[400px]:w-[30px] sm:w-9"><Icon name={icon} className="size-3.5" /></span>
      <span className="channel-event-label min-w-0 flex-1 wrap-anywhere">{children}</span>
      <span className="shrink-0 whitespace-nowrap"><MessageTime at={at} /></span>
      <Icon name="chevronDown" className={`size-3.5 ${expanded ? "rotate-180" : ""}`} />
    </button>
  );
}

export function ActivitySummary({
  entries,
  summary,
  prs,
  latestAt,
  expanded,
  toggle,
}: {
  readonly entries: readonly ActivityEntry[];
  readonly summary: string;
  /** Where the pull requests of a run of their events stand, shown in place of `summary` while folded. */
  readonly prs?: readonly PrState[] | undefined;
  readonly latestAt: string;
  readonly expanded: boolean;
  readonly toggle: () => void;
}) {
  const removals = groupedRemovals(entries);
  if (removals) {
    return (
      <ChannelActivityButton icon="members" at={latestAt} expanded={expanded} toggle={toggle}>
        {removals.by} removed <span className="font-medium">{removals.members}</span>
      </ChannelActivityButton>
    );
  }
  const updates = expanded ? [] : groupedTaskUpdates(entries);
  const shown = updates.slice(0, 3);
  const remaining = updates.length - shown.length;
  return (
    <button
      type="button"
      aria-expanded={expanded}
      onClick={toggle}
      className={`flex w-full cursor-pointer items-start gap-2.5 rounded-md py-1 text-left text-xs hover:bg-ink-100 sm:gap-3 dark:hover:bg-ink-800 ${QUIET_TEXT}`}
    >
      <span className="flex w-9 shrink-0 justify-center">
        <Icon name={expanded ? "chevronDown" : "next"} className="size-5 rounded-full bg-ink-100 p-0.5 dark:bg-ink-800" />
      </span>
      <span className="min-w-0 flex-1">
        {prs !== undefined && !expanded ? (
          <PrStates prs={prs} summary={summary} />
        ) : shown.length === 0 ? (
          <span className="leading-5 font-medium break-words">{summary}{expanded && " · Hide"}</span>
        ) : (
          <>
            {shown.map(({ ref, label, status, release }) => (
              <span key={ref} className="flex flex-wrap items-baseline gap-x-2 py-0.5">
                <span className={REF_TEXT}>{ref}</span>
                <Outcome label={label} done={status === "done"} release={release} />
              </span>
            ))}
            <span className={shown.length === entries.length ? "sr-only" : "text-[11px]"}>
              {remaining > 0 && `+${remaining} more · `}{entries.length} updates
            </span>
          </>
        )}
      </span>
      {!expanded && <span className="shrink-0 leading-5"><MessageTime at={latestAt} /></span>}
    </button>
  );
}

const PR_TONE = { good: DONE_TEXT, bad: "text-red-700 dark:text-red-300", plain: "" } as const;

/**
 * Each pull request on one line: where it stands now, or what changed since its row above, its parts colored by
 * whether they need a look. Failed checks keep their names in view.
 */
function PrStates({ prs, summary }: { readonly prs: readonly PrState[]; readonly summary: string }) {
  return (
    <>
      <span className="sr-only">{summary}</span>
      {prs.map(({ label, parts }) => (
        <span key={label} aria-hidden="true" className="flex flex-wrap items-baseline gap-x-1.5 py-0.5 leading-5">
          <span className="font-semibold text-ink-700 dark:text-ink-200">{label}</span>
          {parts.map((part) => (
            <Fragment key={part.text}>
              <span>·</span>
              <span className={`font-medium break-words ${PR_TONE[part.tone]}`}>
                {part.tone === "good" ? <TaskStatusText text={part.text} /> : part.text}
              </span>
            </Fragment>
          ))}
        </span>
      ))}
    </>
  );
}

const QUESTION_TITLE = "font-semibold text-ink-900 dark:text-ink-100";
/** A chosen option reads as a picked chip, quieter than the agent's own words above it. */
const CHOICE = "rounded-md bg-ink-100 px-1.5 py-0.5 font-medium text-ink-900 dark:bg-ink-800 dark:text-ink-100";

/**
 * Each question stays with its answer, including in the narrow Task pane on a wide screen: the question quiet, its
 * chosen options as chips under it (beside it when there is room), and words typed instead as plain text.
 */
function AnswerList({ answers }: { readonly answers: readonly QuestionAnswer[] }) {
  return (
    <dl className="grid gap-x-4 font-reading text-[13px] leading-5 @lg:grid-cols-[fit-content(45%)_minmax(0,1fr)] @lg:gap-y-2">
      {answers.map(({ question, chosen, other }, index) => (
        <Fragment key={index}>
          <dt className="text-balance text-ink-600 not-first:mt-3 @lg:not-first:mt-0 @lg:pt-0.5 dark:text-ink-300">{question}</dt>
          <dd className="mt-1 flex min-w-0 flex-col items-start gap-1 @lg:mt-0">
            {chosen.length > 0 && (
              <ul className="flex flex-wrap gap-1">
                {chosen.map((choice, i) => <li key={i} data-answer className={`${CHOICE} whitespace-pre-wrap`}>{choice}</li>)}
              </ul>
            )}
            {other !== undefined && (
              <p className="pt-0.5 whitespace-pre-wrap text-ink-900 dark:text-ink-100">
                <span className="text-xs text-ink-500 dark:text-ink-400">Other: </span>
                <span data-answer>{other}</span>
              </p>
            )}
            {chosen.length === 0 && other === undefined && <span className="pt-0.5 text-ink-500 italic dark:text-ink-400">No answer</span>}
          </dd>
        </Fragment>
      ))}
    </dl>
  );
}

/** The full questions with every option; once answered, the chosen options stand out as picked chips. */
function EarlierQuestions({ questions, answers }: { readonly questions: readonly TaskWaitingQuestion[]; readonly answers?: readonly QuestionAnswer[] | undefined }) {
  return (
    <ol className="mt-2 space-y-3 font-reading text-sm">
      {questions.map((question, index) => {
        const answer = answers?.[index];
        return (
          <li key={index}>
            <strong className={QUESTION_TITLE}>{index + 1}. {question.text}</strong>{" "}
            <span className="text-xs">{question.multi ? "Choose any" : "Choose one"}</span>
            {question.detail && <div className="request-prose mt-1"><Markdown text={question.detail} /></div>}
            <ul className="mt-1 list-disc space-y-1 pl-5 marker:text-ink-400">
              {question.options.map((option, i) => {
                const chosen = answer?.chosen.includes(option.text) === true;
                return (
                  <li key={i} data-chosen={chosen || undefined}>
                    <span className={`whitespace-pre-wrap ${chosen ? `${CHOICE} inline-flex items-center gap-1` : "text-ink-800 dark:text-ink-200"}`}>
                      {chosen && <Icon name="check" className="size-3 shrink-0 text-emerald-700 dark:text-emerald-400" />}
                      {option.text}
                    </span>
                    {option.detail && <span className="block text-[13px]">{option.detail}</span>}
                  </li>
                );
              })}
            </ul>
            {answer?.other !== undefined && (
              <p className="mt-1 pl-5 whitespace-pre-wrap text-ink-900 dark:text-ink-100">
                <span className="text-xs text-ink-500 dark:text-ink-400">Other: </span>{answer.other}
              </p>
            )}
          </li>
        );
      })}
    </ol>
  );
}

const WAIT_ICONS = {
  answer: "thread",
  approval: "thread",
  external: "clock",
  answered: "backlink",
  discussed: "thread",
  approved: "check",
  declined: "close",
} as const;

type ReplyKind = "answered" | "discussed" | "approved" | "declined";
const isReplyKind = (kind: TaskWait["kind"]): kind is ReplyKind => kind === "answered" || kind === "discussed" || kind === "approved" || kind === "declined";

/** The surface of a reply shown alone (its request is not on the page), matching the waiting card above the conversation. */
const HANDOFF_SURFACE = {
  request: "bg-ink-50 ring-ink-200 dark:bg-ink-800/40 dark:ring-ink-700/60",
  answered: "bg-white ring-ink-200 shadow-xs dark:bg-ink-900 dark:ring-ink-700",
  discussed: "bg-white ring-ink-200 shadow-xs dark:bg-ink-900 dark:ring-ink-700",
  approved: "bg-emerald-50/50 ring-emerald-700/20 dark:bg-emerald-950/25 dark:ring-emerald-400/25",
  declined: "bg-red-50/50 ring-red-700/20 dark:bg-red-950/25 dark:ring-red-400/25",
} as const;

/** Inside a request's card, the band that says how it ended: the reply's own fill, or the request's while nothing answered it. */
const OUTCOME_FILL = {
  answered: "bg-white dark:bg-ink-900",
  discussed: "bg-white dark:bg-ink-900",
  approved: "bg-emerald-50/60 dark:bg-emerald-950/25",
  declined: "bg-red-50/60 dark:bg-red-950/25",
  pending: "",
} as const;

const DISCUSS_TEXT = "text-amber-800 dark:text-amber-300";
const REPLY_TONE = {
  answered: "text-emerald-700 dark:text-emerald-400",
  approved: "text-emerald-700 dark:text-emerald-400",
  declined: "text-red-700 dark:text-red-300",
  discussed: DISCUSS_TEXT,
} as const;
// A discussion approved nothing: it never shows the green check.
const REPLY_ICON = { answered: "check", approved: "check", declined: "close", discussed: "thread" } as const;
const REPLY_VERB = { answered: "answered", approved: "approved", declined: "declined", discussed: "wants to discuss first, not approved" } as const;
const PERSON = "font-medium text-ink-700 dark:text-ink-200";

/** Briefly mark a row someone was taken to. */
export function flashRow(row: HTMLElement): void {
  row.removeAttribute("data-handoff-flash");
  void row.offsetWidth;
  row.setAttribute("data-handoff-flash", "true");
  window.setTimeout(() => row.removeAttribute("data-handoff-flash"), 1_600);
}

/** The message list's way to a message whose row is not drawn yet, such as one folded in a group of updates. */
export const RevealSeqContext = createContext<((seq: number) => void) | undefined>(undefined);

/** Scroll the other end of a handoff into view and flash it; one folded out of sight is unfolded first. */
function revealMessage(from: Element, seq: number, reveal: ((seq: number) => void) | undefined): void {
  const row = from.closest("ol, ul")?.querySelector<HTMLElement>(`li[data-conv-seq="${seq}"]`);
  if (!row || (reveal && row.querySelector('[data-channel-activity][aria-expanded="false"]'))) {
    reveal?.(seq);
    return;
  }
  row.scrollIntoView({ block: "center", behavior: "smooth" });
  flashRow(row);
}

/** Keep the direction in the accessible name and in copied text. */
export function JumpDown() {
  return <><span className="sr-only">↓</span><Icon name="down" className="inline size-3" /></>;
}

export function HandoffJump({ to, label, children, className = "" }: {
  readonly to: Pick<HandoffEnd, "seq" | "at">;
  /** What is there, for the tooltip. */
  readonly label?: string | undefined;
  readonly children: ReactNode;
  readonly className?: string;
}) {
  const reveal = useContext(RevealSeqContext);
  return (
    <button
      type="button"
      onClick={(event) => revealMessage(event.currentTarget, to.seq, reveal)}
      title={`Go to [${to.seq}] · ${formatFullDateTime(to.at)}${label ? `\n${label}` : ""}`}
      className={`cursor-pointer rounded text-left outline-signal-500 hover:text-ink-900 focus-visible:outline-2 focus-visible:outline-solid dark:hover:text-white ${className}`}
    >
      {children}
    </button>
  );
}

/** How long after `from` `to` came: `within a minute`, `12 min later`. */
export const later = (from: string, to: string): string => {
  const span = roughSpan(from, to);
  return span === "under a minute" ? "within a minute" : `${span} later`;
};

/**
 * The foot of a request's card: when it was asked and how it ended. Answered: by whom, when, how long after, what
 * it set the Task to, and any words with it. Not answered: whom it still waits for and since when, or what ended it.
 */
function ExchangeOutcome({ askedAt, whom, handoff, rowRef, onResize }: {
  readonly askedAt: string;
  readonly whom: string | undefined;
  readonly handoff: Handoff | undefined;
  readonly rowRef: RefObject<HTMLLIElement | null>;
  readonly onResize: () => void;
}) {
  const reply = handoff?.reply;
  const flow = "flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-ink-500 dark:text-ink-400";
  const line = `${flow} text-xs leading-5`;
  const meta = `${flow} text-[11px] leading-4`;
  // Each piece wraps whole, so a phone breaks the line between pieces, never inside one.
  const asked = <span className="whitespace-nowrap">Asked <MessageTime at={askedAt} /></span>;
  if (reply !== undefined && isReplyKind(reply.kind)) {
    const kind = reply.kind;
    const said = reply.wait;
    const words = said === undefined || said.answers !== undefined ? "" : said.text;
    const who = (
      <>
        <span>
          <Icon name={REPLY_ICON[kind]} className={`mr-1.5 inline size-3.5 align-[-0.2em] ${REPLY_TONE[kind]}`} />
          <Who handle={reply.handle} className={PERSON} /> <span className={kind === "answered" ? "" : REPLY_TONE[kind]}>{REPLY_VERB[kind]}</span>{" "}
          <span className="whitespace-nowrap"><MessageTime at={reply.at} /></span>
        </span>
        {handoff?.absorbed !== true && <span className="font-mono text-[11px] whitespace-nowrap tabular-nums">[{reply.seq}] <JumpDown /></span>}
      </>
    );
    return (
      <div data-outcome={kind} className={`border-ink-200 px-3 py-2 not-first:border-t dark:border-ink-700/60 ${OUTCOME_FILL[kind]}`}>
        {/* Who answered and when, then when it was asked, how long after, and what the answer set the Task to. */}
        {handoff?.absorbed === true ? <p className={line}>{who}</p> : (
          <HandoffJump to={reply} className={line}>{who}</HandoffJump>
        )}
        <p className={meta}>
          {asked}
          <span className="whitespace-nowrap">· {later(askedAt, reply.at)}</span>
          {said?.transition && <span className="whitespace-nowrap">· {said.transition.from} → {said.transition.to}</span>}
        </p>
        {words !== "" && (
          <div className="mt-1 font-reading text-sm text-ink-900 dark:text-ink-100">
            <CollapsibleMessageBody text={words} mentions={undefined} collapsible rowRef={rowRef} onUserResize={onResize} />
          </div>
        )}
      </div>
    );
  }
  const ended = handoff?.ended;
  if (ended !== undefined) {
    return (
      <div data-outcome="ended" className="border-ink-200 px-3 py-2 not-first:border-t dark:border-ink-700/60">
        <HandoffJump to={ended} className={line}>
          <span>Not answered: {ended.why === "replaced" ? "replaced by a later request" : "the Task stopped waiting"}</span>
          <span className="whitespace-nowrap"><MessageTime at={ended.at} /></span>
          <span className="font-mono text-[11px] whitespace-nowrap tabular-nums">[{ended.seq}] <JumpDown /></span>
        </HandoffJump>
        <p className={meta}>{asked}</p>
      </div>
    );
  }
  if (handoff?.open === true) {
    return (
      <div data-outcome="open" className="border-ink-200 px-3 py-2 not-first:border-t dark:border-ink-700/60">
        <p className={line}>
          <Icon name="clock" className="size-3.5 shrink-0" />
          <span>
            Waiting for {whom === undefined ? "an answer" : <Who handle={whom} className={PERSON} />} <span className="whitespace-nowrap">since <MessageTime at={askedAt} /></span>
          </span>
          <span className="whitespace-nowrap">· {roughSpan(askedAt, new Date().toISOString())} so far</span>
        </p>
      </div>
    );
  }
  return null;
}

/** A reply whose request is on the page, at the reply's own time: one line that points back up to the exchange. */
function AnsweredAbove({ kind, request, message }: { readonly kind: ReplyKind; readonly request: HandoffEnd; readonly message: MessageDto }) {
  const asked = request.kind === "approval" ? "request" : "question";
  const transition = "waiting → in progress";
  return (
    <>
      <span aria-hidden="true" className="flex w-9 shrink-0 justify-center pt-0.5">
        <Icon name={REPLY_ICON[kind]} className={`size-4 ${REPLY_TONE[kind]}`} />
      </span>
      <div className="flex min-w-0 flex-1 items-baseline gap-2 text-[13px] leading-5 @max-[18rem]:text-xs">
        <HandoffJump to={request} label={request.excerpt} className="min-w-0 text-ink-600 dark:text-ink-300">
          <Who handle={message.sender_handle} className="font-semibold text-ink-800 dark:text-ink-200" />{" "}
          <span className={kind === "answered" ? "" : REPLY_TONE[kind]}>{kind === "discussed" ? "wants to discuss" : REPLY_VERB[kind]}</span>{" "}
          <Who handle={request.handle} className="font-semibold text-ink-800 dark:text-ink-200" />'s {asked}
          {kind === "discussed" && " first, not approved"} <Icon name="send" className="inline size-3" />{" "}
          <span className="text-xs text-ink-500 dark:text-ink-300">· {transition}</span>
        </HandoffJump>
        <span className="ml-auto whitespace-nowrap"><MessageTime at={message.created_at} /></span>
      </div>
    </>
  );
}

type PinnedRequest = { id: string; text: string } | undefined;
export const SetPinnedRequest = createContext<((shown: PinnedRequest) => void) | undefined>(undefined);
const PinnedRequestContext = createContext<PinnedRequest>(undefined);

/** Each workroom pairs its own mounted request card and timeline, even beside another open Task. */
export function TaskRequestScope({ children }: { readonly children: ReactNode }) {
  const [shown, setShown] = useState<PinnedRequest>();
  return (
    <SetPinnedRequest value={setShown}>
      <PinnedRequestContext value={shown}>{children}</PinnedRequestContext>
    </SetPinnedRequest>
  );
}

/** Only the live request above the conversation accepts input. These are its historical events. */
export function TaskWaitUpdate({ wait, handoff, message, expanded, toggle, rowRef, onResize }: {
  readonly wait: TaskWait;
  readonly handoff: Handoff | undefined;
  readonly message: MessageDto;
  readonly expanded: boolean;
  readonly toggle: () => void;
  readonly rowRef: RefObject<HTMLLIElement | null>;
  readonly onResize: () => void;
}) {
  const repeated = repeatsPinnedRequest(useContext(PinnedRequestContext), message.id, wait, handoff);
  const folded = repeated && !expanded;
  const { kind, questions, transition } = wait;
  const request = handoff?.request;
  if (isReplyKind(kind) && request !== undefined) return <AnsweredAbove kind={kind} request={request} message={message} />;
  const isRequest = kind === "answer" || kind === "approval";
  const reply = isRequest ? handoff?.reply : undefined;
  // A request shows the answers given to it, under each question; a reply alone shows its own.
  const answers = isRequest ? reply?.wait?.answers : wait.answers;
  const text = wait.text;
  const icon = WAIT_ICONS[kind];
  const heading = (
    <>
      <Who handle={message.sender_handle} className="font-semibold text-ink-800 dark:text-ink-200" />{" "}
      <span className={kind === "approved" ? DONE_TEXT : kind === "declined" ? "text-red-700 dark:text-red-300" : kind === "discussed" ? DISCUSS_TEXT : ""}><WhoText text={wait.action} /></span>
    </>
  );
  const showText = !folded && (!questions || expanded) && text !== "";
  // Waiting on something outside Pier is a note, not a handoff: it stays a plain row.
  const card = kind !== "external";
  const surface = isReplyKind(kind) ? HANDOFF_SURFACE[kind] : HANDOFF_SURFACE.request;
  const body = (
    <>
      {answers && !(questions && expanded) && <AnswerList answers={answers} />}
      {showText && (
        <div className={`mt-0.5 font-reading text-sm ${isReplyKind(kind) ? "text-ink-900 dark:text-ink-100" : "text-ink-800 dark:text-ink-200"}`}>
          <CollapsibleMessageBody text={text} mentions={undefined} collapsible rowRef={rowRef} onUserResize={onResize} />
        </div>
      )}
      {questions && expanded && <EarlierQuestions questions={questions} answers={answers} />}
    </>
  );
  const hasBody = (answers !== undefined && !(questions && expanded)) || showText || (questions !== undefined && expanded);
  const outcome = !folded && isRequest && (reply !== undefined || handoff?.ended !== undefined || handoff?.open === true)
    ? <ExchangeOutcome askedAt={message.created_at} whom={wait.whom} handoff={handoff} rowRef={rowRef} onResize={onResize} />
    : null;
  return (
    <>
      <span aria-hidden="true" className="flex w-9 shrink-0 justify-center pt-0.5 text-ink-500 dark:text-ink-300">
        <Icon name={icon} className={`size-4 ${questions ? "pointer-coarse:mt-1.5" : ""}`} />
      </span>
      <div className="@container min-w-0 flex-1 wrap-anywhere">
        <div className="flex items-baseline gap-2 text-[13px] leading-5 @max-[18rem]:text-xs">
          <div className="flex min-w-0 flex-wrap items-baseline gap-x-1.5">
            {questions || repeated ? (
              <button
                type="button"
                aria-expanded={expanded}
                onClick={toggle}
                className="flex min-w-0 cursor-pointer items-center gap-1 rounded text-left hover:text-ink-900 pointer-coarse:-my-1.5 pointer-coarse:min-h-11 dark:hover:text-white"
              >
                <span className="min-w-0">{heading}</span>
                <Icon name="chevronDown" className={`size-3.5 shrink-0 ${expanded ? "rotate-180" : ""}`} />
              </button>
            ) : <span>{heading}</span>}
            {transition && (!questions || expanded) && !(isRequest && requestSettled(handoff)) && (
              <span data-row-transition className={`text-xs text-ink-500 dark:text-ink-300 ${folded ? "@max-sm:sr-only" : ""}`}>
                · <span className={transition.to === "waiting" ? "@max-md:sr-only" : "@max-[18rem]:sr-only"}>{transition.from} → </span>{transition.to}
              </span>
            )}
          </div>
          <span className="ml-auto whitespace-nowrap"><MessageTime at={message.created_at} /></span>
        </div>
        {card && (hasBody || outcome !== null) ? (
          <div className={`mt-1.5 max-w-3xl overflow-hidden rounded-lg ring-1 ${surface}`}>
            {hasBody && <div className="px-3 py-2.5">{body}</div>}
            {outcome}
          </div>
        ) : hasBody && body}
      </div>
    </>
  );
}
