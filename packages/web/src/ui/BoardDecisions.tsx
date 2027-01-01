import { useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode } from "react";

import type { TaskDto } from "@pier/shared/protocol";
import { Icon, ICON_BUTTON_SM, LIST_CHOICE, OUTLINE_BUTTON, QUESTION_BOX, YouDot } from "@pier/design/bits";

import { hashForTarget, withMessage } from "../routeHash.ts";
import { besideCursor, requestSources, type Decision, type DecisionCursor } from "../tasks/boardDecisions.ts";
import {
  clampDecisionSide, DECISION_SPLIT_STEP, decisionSideStore, decisionSideWidth, maxDecisionSide, minDecisionSide, type DecisionRoom,
} from "../tasks/decisionSplit.ts";
import { waitAge } from "../tasks/liveLabels.ts";
import { linkNamedPullRequests } from "../tasks/waitingPrompt.ts";
import { BoardDecisionSources } from "./BoardDecisionSources.tsx";
import { DecisionDiscuss } from "./DiscussRequest.tsx";
import { QuestionTitle } from "./QuestionCardForm.tsx";
import { LaterMenuSlot } from "./LazyLater.tsx";
import { useSession } from "./session.ts";
import { SomedayList } from "./SomedayList.tsx";
import { decidedOnTask, RequestLeft, ReviewOnTask, TaskReply } from "./TaskReply.tsx";
import { ResizeHandle } from "./ResizeHandle.tsx";
import { useRequestGuard } from "./requestGuard.ts";
import { WaitingRequest } from "./WaitingRequests.tsx";
import { Who } from "./Who.tsx";
import { RefStub } from "./RefStub.tsx";
import { RequestText } from "./RequestText.tsx";

export interface QueueProps {
  readonly items: readonly Decision[];
  readonly someday: readonly Decision[];
  readonly cursor: DecisionCursor | undefined;
  /** What the reader chose by name, once it no longer waits on them: nothing takes its place until they go on. */
  readonly left?: { readonly decision: Decision; readonly sending: boolean } | undefined;
  /** Opens the request the reader chose by name. */
  select(id: string): void;
  /** Goes on to the one before or after. */
  step(id: string): void;
}

/** Let a tall reply scroll far enough to reach Send before it sticks beside a longer source. */
function fitReply(side: HTMLDivElement | null) {
  const desk = side?.closest<HTMLElement>("[data-board-desk]");
  const reply = side?.querySelector<HTMLElement>(".decision-answer");
  if (!side || !desk || !reply) return;
  const measure = () => side.style.setProperty("--reply-space", `${desk.clientHeight - reply.offsetHeight}px`);
  measure();
  const observer = new ResizeObserver(measure);
  observer.observe(desk);
  observer.observe(reply, { box: "border-box" });
  return () => observer.disconnect();
}

function TaskDecision({ task, sources, queue, queueFirst, saved }: {
  readonly saved: ReactNode;
  readonly queueFirst: boolean;
  readonly task: TaskDto;
  readonly sources: ReturnType<typeof requestSources>;
  readonly queue: ReactNode;
}) {
  const request = (
    <div className="request-prose decision-note">
      <RequestText task={task} chat text={linkNamedPullRequests(sources.note)} requestLead={!task.waiting_questions?.length} youDot={!task.waiting_questions?.length} />
    </div>
  );
  const material = (
    <div key="material" className="decision-material">
      <BoardDecisionSources task={task} sources={sources}>{queueFirst ? null : request}</BoardDecisionSources>
      {queueFirst && queue}
    </div>
  );
  const side = (
    <div key="reply" className="decision-side" ref={fitReply}>
      <div className={`decision-answer ${QUESTION_BOX.yours}`}>
        <h3 tabIndex={-1}>
          {task.waiting_on === "approval" ? "Your decision" : "Your reply"}
        </h3>
        {task.waiting_questions?.length === 1 && task.waiting_questions[0] && <QuestionTitle question={task.waiting_questions[0]} yours />}
        {(sources.hasPrimary || queueFirst) && request}
        {decidedOnTask(task) ? <ReviewOnTask taskRef={task.ref} /> : <TaskReply task={task} variant="board" />}
        <DecisionDiscuss task={task} />
      </div>
      {!queueFirst && queue}
      {saved}
    </div>
  );
  // Keep the question ahead of the queue for keyboard users, even when the queue is on the left.
  return queueFirst ? [side, material] : [material, side];
}

const subscribeSide = (listener: () => void) => decisionSideStore.subscribe(listener);
const chosenSide = () => decisionSideStore.get();

/** The row's width and the root font size, which the columns' bounds are in. */
function roomOf(layout: HTMLElement): DecisionRoom {
  return { row: layout.clientWidth, rem: Number.parseFloat(getComputedStyle(document.documentElement).fontSize) || 16 };
}

/** The line between the request and the reply column; hidden where the desk stacks them (see `boardViews.css`). */
function DecisionSplit({ chosen, queueFirst }: { readonly chosen: number | undefined; readonly queueFirst: boolean }) {
  const handle = useRef<HTMLDivElement>(null);
  const [room, setRoom] = useState<DecisionRoom>({ row: 0, rem: 16 });
  useLayoutEffect(() => {
    const layout = handle.current?.parentElement;
    if (!layout) return;
    const measure = () => setRoom((was) => {
      const next = roomOf(layout);
      return next.row === was.row && next.rem === was.rem ? was : next;
    });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(layout);
    return () => observer.disconnect();
  }, []);
  // Read again when the reader acts: a new root font size need not change the row's width.
  const live = (): DecisionRoom => {
    const layout = handle.current?.parentElement;
    return layout ? roomOf(layout) : room;
  };
  return (
    <ResizeHandle
      ref={handle}
      label="Resize columns"
      grows="left"
      value={decisionSideWidth(room, chosen, queueFirst)}
      min={minDecisionSide(room.rem)}
      max={maxDecisionSide(room)}
      step={DECISION_SPLIT_STEP}
      measure={() => decisionSideWidth(live(), chosen, queueFirst)}
      onResize={(width) => decisionSideStore.set(clampDecisionSide(width, live()))}
      onReset={() => decisionSideStore.reset()}
      className="decision-split"
    />
  );
}

function DecisionTitle({ id, children }: { readonly id: string; readonly children: ReactNode }) {
  const heading = useRef<HTMLHeadingElement>(null);
  useLayoutEffect(() => {
    const element = heading.current;
    if (!element) return;
    element.closest("[data-board-desk]")?.scrollTo(0, 0);
    if (document.activeElement === document.body || document.activeElement?.closest("[data-board-desk]")) {
      element.focus({ preventScroll: true });
    }
  }, [id]);
  return <h2 tabIndex={-1} ref={heading} className="title-type text-[15px] leading-snug">{children}</h2>;
}

/** A long queue beside Someday scrolls within its column. Keep the current request in sight on J and K. */
function revealCurrent(row: HTMLSpanElement | null) {
  const queue = row?.parentElement;
  if (!row || !queue) return;
  const reveal = () => {
    if (queue.scrollHeight <= queue.clientHeight) return;
    const item = row.getBoundingClientRect();
    const list = queue.getBoundingClientRect();
    if (item.bottom > list.bottom) queue.scrollTop += item.bottom - list.bottom;
    else if (item.top < list.top) queue.scrollTop -= list.top - item.top;
  };
  // The reply sets the space left for the list after its children mount.
  const observer = new ResizeObserver(reveal);
  observer.observe(queue);
  return () => observer.disconnect();
}

export function BoardDecisions({ items, cursor, left, select, step, now, someday }: QueueProps & { readonly now: number }) {
  const side = useSyncExternalStore(subscribeSide, chosenSide);
  const index = cursor?.index ?? 0;
  const active = left?.decision ?? items[index];
  const { previous, next } = besideCursor(items, cursor, left !== undefined);
  const onward = next ?? items[0];
  const key = JSON.stringify([active?.id, active?.request, left !== undefined]);
  const guard = useRequestGuard(key, cursor?.chosen ? undefined : active?.id);
  const { me } = useSession();
  const card = active && "card" in active ? active.card : undefined;
  const task = left ? undefined : card?.task;
  const sources = useMemo(() => task && requestSources(task, me.handle), [task, me.handle]);
  if (active === undefined) return null;
  const saved = someday.length > 0 && <SomedayList items={someday} />;
  const entry = "message" in active ? active.message : undefined;
  const who = card?.task.waiting_by ?? card?.task.assignee ?? entry?.message.sender_handle;
  const age = task && waitAge(task, now);
  const queueFirst = items.length > 1 && sources?.hasPrimary === false;
  const queue = items.length > (left ? 0 : 1) && (
    <nav className="decision-queue" aria-label="Decision queue">
      <h3>Requests <span>J / K</span></h3>
      <div className="decision-choices">
        {items.map((item) => {
          const current = item.id === active.id;
          const pending = "card" in item ? item.card.task : undefined;
          const by = "message" in item ? item.message.message.sender_handle : pending?.waiting_by ?? pending?.assignee;
          const since = pending && waitAge(pending, now);
          const label = (
            <span className="flex min-w-0 flex-1 flex-col gap-1">
              <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-ink-600 dark:text-ink-300">
                <RefStub text={"card" in item ? item.card.task.ref : item.message.target} />
                {by && <Who handle={by} size="icon" className="truncate" />}
                {pending?.home && <span className="truncate">{pending.home.target}</span>}
                <span className="ml-auto flex items-center gap-1 tabular-nums"><YouDot label="Waits on you" />{since}</span>
              </span>
              <span className={`${item.asks ? "line-clamp-1" : "line-clamp-2"} text-sm font-semibold wrap-anywhere`}>{item.title}</span>
              {item.asks && <span className="line-clamp-2 text-xs text-ink-600 wrap-anywhere dark:text-ink-300">{item.asks}</span>}
            </span>
          );
          return current ? (
            <span key={item.id} ref={saved && !queueFirst ? revealCurrent : undefined} aria-current="true" className={LIST_CHOICE}>{label}</span>
          ) : (
            <button key={item.id} type="button" title={item.asks ? `${item.title}\n${item.asks}` : item.title} className={LIST_CHOICE} onClick={() => select(item.id)}>
              {label}
              <Icon name="next" className="size-3.5 shrink-0 self-center" />
            </button>
          );
        })}
      </div>
    </nav>
  );
  // A lone message approval also has a right column when there are saved decisions.
  const split = task !== undefined || Boolean(queue || saved);
  return (
    <section className="board-decisions" data-decision={active.ref ?? active.id} aria-label="Decisions" {...guard}>
      <div className="decision-top">
        <div className="decision-info">
          {card && <RefStub text={card.task.ref} href={hashForTarget(card.task.ref)} />}
          {entry && <RefStub text={entry.target} href={withMessage(hashForTarget(entry.target), entry.message.conv_seq)} />}
          {who && <Who handle={who} />}
          {card?.task.home && <span>{card.task.home.target}</span>}
          {age && <span className="font-mono">{age} ago</span>}
          {!left && cursor?.askedAgain && <strong role="status">Asked again</strong>}
          {!left && <LaterMenuSlot name={entry?.target ?? active.ref ?? active.id} target={active.laterTarget} />}
        </div>
        <nav aria-label="Switch requests">
          <button type="button" className={ICON_BUTTON_SM} aria-label="Previous request" title="Previous request (K)" disabled={!previous} onClick={() => previous && step(previous.id)}><Icon name="back" /></button>
          <span>{left ? `${items.length} left` : `${index + 1} of ${items.length}`}</span>
          <button type="button" className={ICON_BUTTON_SM} aria-label="Next request" title="Next request (J)" disabled={!next} onClick={() => next && step(next.id)}><Icon name="next" /></button>
        </nav>
        <DecisionTitle id={key}>{active.title}</DecisionTitle>
      </div>
      <div className="decision-layout" data-queue-first={queueFirst || undefined} key={key} style={split && side !== undefined ? { "--decision-side": `${side}px` } as CSSProperties : undefined}>
        {task && sources && <TaskDecision task={task} sources={sources} queue={queue} queueFirst={queueFirst} saved={saved} />}
        {(entry || left) && (
          <>
            {left ? (
              <div className={QUESTION_BOX.others} data-request-left>
                <RequestLeft sending={left.sending}>
                  {onward && <button type="button" className={`${OUTLINE_BUTTON} mt-3`} onClick={() => step(onward.id)}>Go to the next request</button>}
                </RequestLeft>
              </div>
            ) : entry && <WaitingRequest entry={entry} />}
            {saved ? <div className="decision-side">{queue}{saved}</div> : queue}
          </>
        )}
        {split && <DecisionSplit chosen={side} queueFirst={queueFirst} />}
      </div>
    </section>
  );
}
