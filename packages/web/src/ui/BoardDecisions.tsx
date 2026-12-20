import { ArrowDown, ArrowUp, ChevronLeft, ChevronRight } from "lucide-react";
import { useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode } from "react";

import type { TaskDto } from "@pier/shared/protocol";

import { Markdown } from "../messages/Markdown.tsx";
import { hashForTarget, withMessage } from "../routeHash.ts";
import { requestSources, type Decision, type DecisionCursor } from "../tasks/boardDecisions.ts";
import {
  clampDecisionSide, DECISION_SPLIT_STEP, decisionSideStore, decisionSideWidth, maxDecisionSide, minDecisionSide, type DecisionRoom,
} from "../tasks/decisionSplit.ts";
import { reviewedOnTaskPage } from "../tasks/waitingOptions.ts";
import { waitAge } from "../tasks/liveLabels.ts";
import { linkNamedPullRequests, requestKeyForTask } from "../tasks/waitingPrompt.ts";
import { ICON_BUTTON_SM, LINK, OUTLINE_BUTTON } from "./bits.tsx";
import { BoardDecisionSources } from "./BoardDecisionSources.tsx";
import { DecisionDiscuss } from "./DiscussRequest.tsx";
import { LaterMenuSlot } from "./LazyLater.tsx";
import { useSession } from "./session.ts";
import { TaskLink } from "./TaskLink.tsx";
import { useTaskActions } from "./TaskPanel.tsx";
import { ResizeHandle } from "./ResizeHandle.tsx";
import { QUESTION_BOX, TaskWaitingBox } from "./TaskWaitingBox.tsx";
import { WaitingRequests } from "./WaitingRequests.tsx";
import { Who } from "./Who.tsx";

export interface QueueProps {
  readonly items: readonly Decision[];
  readonly cursor: DecisionCursor | undefined;
  select(id: string): void;
}

/** Never mount an auto-focused form from a saved draft until its author chooses to resume it. */
function Reply({ task }: { readonly task: TaskDto }) {
  const { taskDrafts } = useSession();
  const actions = useTaskActions(task.ref);
  const request = requestKeyForTask(task);
  const [resume, setResume] = useState(() => {
    const saved = taskDrafts.get(task.ref);
    return saved.decision?.request === request || saved.picks?.request === request || (saved.noteRequest === request && saved.note !== "");
  });
  if (actions.loadFailed) {
    return <TaskLink taskRef={task.ref} className={LINK}>Could not check the request. Open the Task to retry.</TaskLink>;
  }
  if (!actions.task || requestKeyForTask(actions.task) !== request || !(actions.answerable || actions.mayDecide)) {
    return <p className="text-sm" role="status">Checking the request…</p>;
  }
  if (resume) {
    return <button type="button" className={OUTLINE_BUTTON} onClick={() => setResume(false)}>Continue reply</button>;
  }
  return (
    <TaskWaitingBox
      task={task}
      variant="board"
      asking={actions.asking}
      mayDecide={actions.mayDecide}
      answerable={actions.answerable}
      deciding={actions.deciding}
      note={actions.note}
      busy={actions.busy}
      setDeciding={actions.setDeciding}
      setNote={actions.setNote}
      onSubmitDecision={(choice) => void actions.change(choice)}
    />
  );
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

function TaskDecision({ task, children }: { readonly task: TaskDto; readonly children: ReactNode }) {
  const { me } = useSession();
  const direct = useMemo(() => requestSources(task, me.handle), [task, me.handle]);
  const hasMaterial = direct.some(({ kind }) => kind !== "pr");
  const request = <div className="request-prose decision-note"><Markdown chat text={linkNamedPullRequests(task.waiting_note ?? "")} tldr /></div>;
  const kind = task.waiting_action?.kind;
  const review = reviewedOnTaskPage(task) || kind === "pause_runner" || kind === "resume_runner";
  return (
    <>
      <BoardDecisionSources task={task} direct={direct}>{request}</BoardDecisionSources>
      <div className="decision-side" ref={fitReply}>
        <div className={`decision-answer ${QUESTION_BOX.person}`}>
          <h3 tabIndex={-1}>
            {task.waiting_on === "approval" ? "Your decision" : "Your reply"}
            <button type="button" className="decision-jump" onClick={(event) => {
              const page = event.currentTarget.closest("[data-board-desk]");
              page?.scrollTo(0, 0);
              page?.querySelector<HTMLElement>(".decision-top h2")?.focus({ preventScroll: true });
            }}>Read <ArrowUp size={12} /></button>
          </h3>
          {hasMaterial && request}
          {review ? (
            <TaskLink taskRef={task.ref} className={OUTLINE_BUTTON}>{kind === "publish_docs" ? "Review Docs…" : "Review on Task…"}</TaskLink>
          ) : (
            <Reply task={task} />
          )}
          <DecisionDiscuss task={task} />
        </div>
        {children}
      </div>
    </>
  );
}

const subscribeSide = (listener: () => void) => decisionSideStore.subscribe(listener);
const chosenSide = () => decisionSideStore.get();

/** The row's width and the root font size, which the columns' bounds are in. */
function roomOf(layout: HTMLElement): DecisionRoom {
  return { row: layout.clientWidth, rem: Number.parseFloat(getComputedStyle(document.documentElement).fontSize) || 16 };
}

/** The line between the request and the reply column; hidden where the desk stacks them (see `boardViews.css`). */
function DecisionSplit({ chosen }: { readonly chosen: number | undefined }) {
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
      value={decisionSideWidth(room, chosen)}
      min={minDecisionSide(room.rem)}
      max={maxDecisionSide(room)}
      step={DECISION_SPLIT_STEP}
      measure={() => decisionSideWidth(live(), chosen)}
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
  return <h2 tabIndex={-1} ref={heading}>{children}</h2>;
}

export function BoardDecisions({ items, cursor, select, now, empty }: QueueProps & { readonly now: number; readonly empty: ReactNode }) {
  const lastPress = useRef<string | undefined>(undefined);
  const side = useSyncExternalStore(subscribeSide, chosenSide);
  const index = cursor?.index ?? 0;
  const active = items[index];
  const previous = items[index - 1];
  const next = items[index + 1];
  if (active === undefined) return <>{empty}</>;
  const card = "card" in active ? active.card : undefined;
  const entry = "message" in active ? active.message : undefined;
  const who = card?.task.waiting_by ?? card?.task.assignee ?? entry?.message.sender_handle;
  const age = card && waitAge(card.task, now);
  const key = JSON.stringify([active.id, active.request]);
  const queue = items.length > 1 && (
    <nav className="decision-queue" aria-label="Other requests">
      <h3>Other requests <span>J / K</span></h3>
      {items.map((item) => item.id === active.id ? null : (
        <button key={item.id} type="button" title={item.title} onClick={() => select(item.id)}>
          <span>{"card" in item ? item.card.task.ref : item.message.target}</span>
          <span>{item.title}</span>
          <ChevronRight size={14} />
        </button>
      ))}
    </nav>
  );
  // A message request with nothing else waiting has no reply column: its chosen width waits for the next split.
  const split = card !== undefined || Boolean(queue);
  return (
    <section className="board-decisions" data-decision={active.id} aria-label="Decisions" onClickCapture={(event) => {
      // The second click of a double click can land on the next request's button.
      if (event.detail > 1 && lastPress.current !== key) {
        event.preventDefault();
        event.stopPropagation();
      } else if (event.detail > 0) {
        lastPress.current = key;
      }
    }}>
      <div className="decision-top">
        <div className="decision-info">
          {card && <TaskLink taskRef={card.task.ref} className={LINK}>{card.task.ref}</TaskLink>}
          {entry && <a href={withMessage(hashForTarget(entry.target), entry.message.conv_seq)} className={LINK}>{entry.target}</a>}
          {who && <Who handle={who} />}
          {card?.task.home && <span>{card.task.home.target}</span>}
          {age && <span>{age} ago</span>}
          {cursor?.askedAgain && <strong role="status">Asked again</strong>}
          {card && <LaterMenuSlot name={active.id} target={{ conversationId: card.task.workroom_conversation_id, waitingEventId: card.task.waiting_event_id, seq: card.inbox?.needs_me_message?.seq }} />}
        </div>
        <nav aria-label="Switch requests">
          {card && <button type="button" className="decision-jump" onClick={(event) => {
            const answer = event.currentTarget.closest("[data-decision]")?.querySelector<HTMLElement>(".decision-answer");
            answer?.scrollIntoView({ block: "start" });
            answer?.querySelector("h3")?.focus({ preventScroll: true });
          }}>Reply <ArrowDown size={12} /></button>}
          <button type="button" className={ICON_BUTTON_SM} aria-label="Previous request" title="Previous request (K)" disabled={!previous} onClick={() => previous && select(previous.id)}><ChevronLeft size={16} /></button>
          <span>{index + 1} of {items.length}</span>
          <button type="button" className={ICON_BUTTON_SM} aria-label="Next request" title="Next request (J)" disabled={!next} onClick={() => next && select(next.id)}><ChevronRight size={16} /></button>
        </nav>
        <DecisionTitle id={key}>{active.title}</DecisionTitle>
        {card?.task.waiting_urgent && <strong className="col-span-full text-sm text-amber-700 dark:text-amber-300">Urgent · {card.task.waiting_urgent}</strong>}
      </div>
      <div className="decision-layout" key={key} style={split && side !== undefined ? { "--decision-side": `${side}px` } as CSSProperties : undefined}>
        {card && <TaskDecision task={card.task}>{queue}</TaskDecision>}
        {entry && (
          <>
            <WaitingRequests requests={[entry]} className="min-w-0" />
            {queue}
          </>
        )}
        {split && <DecisionSplit chosen={side} />}
      </div>
    </section>
  );
}
