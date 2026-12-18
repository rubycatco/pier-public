import { Fragment, type ReactNode } from "react";

import type { MessageDto } from "@pier/shared/protocol";

import type { canceledReminder, FollowEnd, FollowOutcome, FollowStart, FollowUp } from "../messages/followUps.ts";
import { roughSpan } from "../messages/handoff.ts";
import { formatFullDateTime, formatMessageTime } from "../time.ts";
import { Icon } from "./bits.tsx";
import { MessageTime } from "./MessageBody.tsx";
import { ChannelActivityButton, HandoffJump, later } from "./TaskUpdates.tsx";
import { Who, WhoText } from "./Who.tsx";

const DONE_TEXT = "text-emerald-700 dark:text-emerald-400";
const QUIET_TEXT = "text-ink-500 dark:text-ink-400";
const SEQ = "font-mono text-[11px] whitespace-nowrap tabular-nums";

/** The time at the right is when the reminder was canceled. A separate outcome keeps its jump. */
export function CanceledReminder({ reminder, message, expanded, toggle, disabled, menu }: {
  readonly reminder: NonNullable<ReturnType<typeof canceledReminder>>;
  readonly message: MessageDto;
  readonly expanded: boolean;
  readonly toggle: () => void;
  readonly disabled: boolean;
  readonly menu: ReactNode;
}) {
  const { start, outcome, absorbed, backs } = reminder;
  const due = <time dateTime={start.due} title={formatFullDateTime(start.due)}>{formatMessageTime(start.due)}</time>;
  const canceled = <>Canceled at <MessageTime at={outcome.at} /></>;
  return (
    <>
      <ChannelActivityButton icon="clock" at={outcome.at} expanded={expanded} toggle={toggle} disabled={disabled}>
        <span>{outcome.handle}</span> canceled the {start.every ? "recurring" : due} reminder
      </ChannelActivityButton>
      {expanded && (
        <div className="mb-2 ml-9 space-y-2 rounded-[10px] border border-ink-200 bg-ink-50 px-3 py-2 text-[13px] leading-5 wrap-anywhere text-ink-900 dark:border-ink-700 dark:bg-ink-950/40 dark:text-ink-100">
          <div className="flex flex-wrap items-center justify-between gap-x-2">
            <strong>Reminder {start.wake}</strong>
            <span className={`ml-auto text-xs max-[375px]:order-last max-[375px]:basis-full ${QUIET_TEXT}`}>{start.every ? <>Was scheduled {start.every}, first at {due}</> : <>Scheduled for {due}</>}</span>
            {menu}
          </div>
          <p className="text-pretty">
            Set by {message.sender_handle} at <MessageTime at={message.created_at} /> ·{" "}
            {absorbed ? canceled : <HandoffJump to={outcome}>{canceled} [{outcome.seq}] ↓</HandoffJump>}
            {backs && <> · <HandoffJump to={backs.last}>Back {backs.count === 1 ? "once" : `${backs.count} times`}, latest {formatMessageTime(backs.last.at)} ↓</HandoffJump></>}
          </p>
          <p className={`whitespace-pre-wrap ${QUIET_TEXT}`}>{start.reason}</p>
        </div>
      )}
    </>
  );
}

/** True when the row shows a request with how it ended, or an outcome pointing back up to its request. */
export function showsFollowUp(follow: FollowUp | undefined): follow is FollowUp {
  return follow !== undefined && (follow.start !== undefined || (follow.request !== undefined && follow.marker === true));
}

/** What a part of a request came to, said short, after the request's own words. */
function outcomeText(outcome: FollowOutcome, from: string, task: string | undefined, setter: string): ReactNode {
  const name = task === undefined ? "" : `${task} `;
  switch (outcome.kind) {
    case "back":
      return `back ${later(from, outcome.at)}`;
    case "called_off":
      return (
        <>
          called off {later(from, outcome.at)}
          {outcome.handle !== setter && <> by <Who handle={outcome.handle} /></>}
        </>
      );
    case "closed":
      return `ended with the Task, ${later(from, outcome.at)}`;
    case "done":
      return `${name}done ${later(from, outcome.at)}`;
    case "cleared":
      return `${name}done within ${roughSpan(from, outcome.at)}`;
    case "dropped":
      return `${name}no longer needed, ${later(from, outcome.at)}`;
  }
}

/** One outcome: a jump down to its own row, or plain when this row stands in for it. */
function Outcome({ to, absorbed, good, children }: {
  readonly to: Pick<FollowEnd, "seq" | "at">;
  readonly absorbed: boolean;
  readonly good: boolean;
  readonly children: ReactNode;
}) {
  const text = (
    <>
      {good && <Icon name="check" className={`mr-1 inline size-3.5 align-[-0.2em] ${DONE_TEXT}`} />}
      <span className={`font-medium ${good ? DONE_TEXT : "text-ink-700 dark:text-ink-200"}`}>{children}</span>
    </>
  );
  if (absorbed) return <span data-follow-outcome>{text}</span>;
  return (
    <HandoffJump to={to} className="inline" >
      <span data-follow-outcome>{text}</span> <span className={SEQ}>[{to.seq}] ↓</span>
    </HandoffJump>
  );
}

function lead(start: FollowStart, said: string): ReactNode {
  if (start.kind === "needs") return <WhoText text={said} />;
  const wake = <span className={QUIET_TEXT}>(wake {start.wake})</span>;
  if (start.every !== undefined) return <>will come back here {start.every} {wake}</>;
  return (
    <>
      will come back at <time dateTime={start.due} title={formatFullDateTime(start.due)}>{formatMessageTime(start.due)}</time> {wake}
    </>
  );
}

/**
 * A return set or a Task needed first, at its own place, with how each part of it ended and how long after: one line,
 * and a return's reason under it. While a Task needed is not done, how long it has been waited for.
 */
function FollowUpRequest({ start, follow, message, said }: {
  readonly start: FollowStart;
  readonly follow: FollowUp;
  readonly message: MessageDto;
  readonly said: string;
}) {
  const from = message.created_at;
  const pieces: ReactNode[] = [];
  const { backs } = follow;
  if (backs !== undefined) {
    pieces.push(
      <Outcome key="backs" to={backs.last} absorbed={false} good>
        back {backs.count === 1 ? "once" : `${backs.count} times`}, latest {formatMessageTime(backs.last.at)}
      </Outcome>,
    );
  }
  const open: string[] = [];
  for (const [index, { task, outcome }] of (follow.ends ?? []).entries()) {
    if (outcome === undefined) {
      if (task !== undefined) open.push(task);
      continue;
    }
    const good = outcome.kind === "back" || outcome.kind === "done" || outcome.kind === "cleared";
    pieces.push(
      <Outcome key={index} to={outcome} absorbed={follow.absorbedSeq === outcome.seq} good={good}>
        {outcomeText(outcome, from, task, message.sender_handle)}
      </Outcome>,
    );
  }
  if (open.length > 0) {
    pieces.push(
      <span key="open" className="whitespace-nowrap">
        <Icon name="clock" className="mr-1 inline size-3.5 align-[-0.2em]" />
        waiting for {open.join(", ")} · {roughSpan(from, new Date().toISOString())} so far
      </span>,
    );
  }
  const reason = start.kind === "wake" ? start.reason : "";
  return (
    <>
      <span aria-hidden="true" className="flex w-9 shrink-0 justify-center pt-0.5 text-ink-500 dark:text-ink-300">
        <Icon name={start.kind === "wake" ? "clock" : "task"} className="size-4" />
      </span>
      <div className="min-w-0 flex-1 wrap-anywhere">
        <div className="flex items-baseline gap-2 leading-5">
          <p data-follow={start.kind} className="min-w-0 break-words">
            <span className="font-medium text-ink-500 dark:text-ink-400"><Who handle={message.sender_handle} /></span> {lead(start, said)}
            {pieces.map((piece, index) => (
              <Fragment key={index}>
                {/* The dot stays with what follows it when the line wraps. */}
                {" "}<span aria-hidden="true">·</span>{" "}{piece}
              </Fragment>
            ))}
          </p>
          <span className="ml-auto whitespace-nowrap"><MessageTime at={message.created_at} /></span>
        </div>
        {reason !== "" && <p title={reason} className={`line-clamp-2 whitespace-pre-line ${QUIET_TEXT}`}>{reason}</p>}
      </div>
    </>
  );
}

/** An outcome whose request is on the page, at the outcome's own time: one line that points back up to it. */
function FollowUpMarker({ request, message, said }: {
  readonly request: NonNullable<FollowUp["request"]>;
  readonly message: MessageDto;
  readonly said: string;
}) {
  // The return's reason is on its request's row, and when it was due or set on that row's: this row has its own time.
  const text = said
    .replace(/(\(wake \d+\)):[\s\S]*$/, "$1")
    .replace(/^is back, as it said at [^()]+ \(/, "is back (")
    .replace(/^(called off (?:its|@\S+'s) return) at [^()]+ \(/, "$1 (")
    .replace(/ Nothing holds this up now\.$/, "");
  const span = roughSpan(request.at, message.created_at);
  return (
    <>
      <span aria-hidden="true" className="flex w-9 shrink-0 justify-center pt-0.5 text-ink-400 dark:text-ink-500">
        <Icon name="backlink" className="size-3.5" />
      </span>
      <div className="flex min-w-0 flex-1 items-baseline gap-2 leading-5">
        <HandoffJump to={request} className="min-w-0 break-words text-ink-600 dark:text-ink-300">
          <span className="font-medium text-ink-500 dark:text-ink-400"><Who handle={message.sender_handle} /></span> <WhoText text={text} />{" "}
          <span aria-hidden="true">↑</span>{" "}
          <span className={QUIET_TEXT}>· {request.kind === "wake" ? `${span} after it was set` : `${span} after it was needed`}</span>
        </HandoffJump>
        <span className="ml-auto whitespace-nowrap"><MessageTime at={message.created_at} /></span>
      </div>
    </>
  );
}

export function FollowUpRow({ follow, message, said }: { readonly follow: FollowUp; readonly message: MessageDto; readonly said: string }) {
  if (follow.start !== undefined) return <FollowUpRequest start={follow.start} follow={follow} message={message} said={said} />;
  if (follow.request !== undefined) return <FollowUpMarker request={follow.request} message={message} said={said} />;
  return null;
}
