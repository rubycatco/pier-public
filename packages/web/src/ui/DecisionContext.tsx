/**
 * "All context" for a request (T-691): a view over the page with everything needed to approve, decline or answer
 * it. The request whole; each message, Task, Doc section and pull request it cites, opened
 * (`DecisionContextCards.tsx`); and the same controls as the card, docked at the bottom, so the decision is made
 * without going back. Where the Task is now and what it connects to went with the Map (T-1210); since then the view is
 * one column, as tall as what it holds on a wide screen and the whole screen on a phone.
 */

import { Dialog } from "@base-ui/react/dialog";
import { useQueries, useQuery } from "@tanstack/react-query";
import { useMemo, useState, type ReactNode } from "react";

import type { LinkPrDto, MessageDto, TaskDto } from "@pier/shared/protocol";

import { Markdown } from "../messages/Markdown.tsx";
import { previewedMessage } from "../messages/refPreview.ts";
import { statusLabel } from "../tasks/board.ts";
import { citedItems, type CitedItem } from "../tasks/decisionContext.ts";
import { decisionExcerpts, otherCitations } from "../tasks/decisionExcerpts.ts";
import { waitingHeading } from "../tasks/waitingPrompt.ts";
import { ICON_BUTTON, Icon, OUTLINE_BUTTON } from "./bits.tsx";
import { CitedMessageCard, CitedOtherCard, ExcerptCards, messageQuery, MUTED, SECTION_TITLE } from "./DecisionContextCards.tsx";
import { SURFACE } from "./kit.tsx";
import { MessageTime } from "./MessageBody.tsx";
import { useSession, useTask } from "./session.ts";
import { TaskLink } from "./TaskLink.tsx";
import { useTaskActions } from "./TaskPanel.tsx";
import { TaskWaitingBox } from "./TaskWaitingBox.tsx";
import { WhoText } from "./Who.tsx";

type MessageItem = Extract<CitedItem, { kind: "message" }>;
type OtherItem = Exclude<CitedItem, { kind: "message" }>;

function Section({ title, count, children }: { readonly title: string; readonly count?: number; readonly children: ReactNode }) {
  return (
    <section aria-label={title} className="flex min-w-0 flex-col gap-2">
      <h3 className={SECTION_TITLE}>
        {title}
        {count !== undefined && <span className="ml-1.5 font-medium text-ink-400 dark:text-ink-500">{count}</span>}
      </h3>
      {children}
    </section>
  );
}

/** Who asks, since when, and the request text. The excerpts follow as individual cards. */
function RequestCard({ task, note }: { readonly task: TaskDto; readonly note: string }) {
  return (
    <div
      data-decision-request={task.ref}
      className="min-w-0 rounded-xl bg-signal-50/60 px-4 py-3 ring-1 ring-signal-600/25 ring-inset dark:bg-signal-950/35 dark:ring-signal-400/30"
    >
      <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
        <WhoText text={waitingHeading(task)} className="font-semibold text-signal-800 dark:text-signal-200" />
        {task.waiting_since !== null && <MessageTime at={task.waiting_since} />}
      </p>
      {note && (
        <div className="request-prose mt-2 text-[15px]">
          <Markdown chat text={note} tldr />
        </div>
      )}
    </div>
  );
}

function useLinks(taskRef: string) {
  const { api } = useSession();
  return useQuery({ queryKey: ["links", taskRef], queryFn: () => api.links(taskRef), refetchInterval: 60_000 });
}

/** Every pull request the links know, by `owner/name#n` lowercased, for the state of a cited one. */
function knownPrs(links: ReturnType<typeof useLinks>["data"]): ReadonlyMap<string, LinkPrDto> {
  const known = new Map<string, LinkPrDto>();
  for (const node of links?.nodes ?? []) {
    if (node.kind !== "task") continue;
    for (const pr of node.prs) known.set(pr.pr.toLowerCase(), pr);
  }
  return known;
}

/** What is asked, then what it cites, top to bottom. */
function Context({
  task,
  request,
  messages,
  reads,
  others,
  prs,
}: {
  readonly task: TaskDto;
  readonly request: ReturnType<typeof decisionExcerpts>;
  readonly messages: readonly MessageItem[];
  readonly reads: ReadonlyMap<string, MessageDto | null | undefined>;
  readonly others: readonly OtherItem[];
  readonly prs: ReadonlyMap<string, LinkPrDto>;
}) {
  const cited = messages.length + others.length;
  return (
    <div className="flex min-w-0 flex-col gap-5">
      <Section title="The request">
        <RequestCard task={task} note={request.note} />
        <ExcerptCards excerpts={request.excerpts} />
      </Section>
      {cited > 0 && (
        <Section title="What it cites" count={cited}>
          {messages.map((item) => (
            <CitedMessageCard key={item.key} item={item} found={reads.get(item.key)} />
          ))}
          {others.map((item) => (
            <CitedOtherCard key={item.key} item={item} prs={prs} />
          ))}
        </Section>
      )}
    </div>
  );
}

/** The decision, docked under the view: the card's own controls, or what became of the request. */
function Dock({ taskRef }: { readonly taskRef: string }) {
  const actions = useTaskActions(taskRef);
  const { task, mayDecide, answerable } = actions;
  if (task === undefined) return null;
  if (task.status !== "waiting" || !(mayDecide || answerable)) {
    return (
      <footer className="shrink-0 border-t border-ink-200 px-4 py-3 text-sm dark:border-ink-700">
        <span className={MUTED}>
          {task.status === "waiting" ? `Waiting on ${task.waiting_for === null ? "someone" : `@${task.waiting_for}`}, not on you.` : `Nothing waits on you here now: ${statusLabel(task)}.`}
        </span>
      </footer>
    );
  }
  return (
    <TaskWaitingBox
      task={task}
      asking={actions.asking}
      mayDecide={mayDecide}
      answerable={answerable}
      deciding={actions.deciding}
      note={actions.note}
      busy={actions.busy}
      setDeciding={actions.setDeciding}
      setNote={actions.setNote}
      onSubmitDecision={(choice) => void actions.change(choice)}
      variant="dock"
    />
  );
}

export interface DecisionContextProps {
  readonly taskRef: string;
  onClose(): void;
}

export function DecisionContext({ taskRef, onClose }: DecisionContextProps) {
  const { api, me } = useSession();
  const live = useTask(taskRef).data?.task;
  // The request as it was asked: once it is decided the Task waits no more, and the view keeps showing what was
  // decided on (with the Dock saying so) instead of emptying under the reader.
  const [asked, setAsked] = useState<TaskDto | undefined>(undefined);
  if (live !== undefined && live.status === "waiting" && live !== asked) setAsked(live);
  const task = asked ?? live;
  const links = useLinks(taskRef);
  const request = useMemo(() => decisionExcerpts(task?.waiting_note ?? "", taskRef, me.handle), [task?.waiting_note, taskRef, me.handle]);
  const cited = useMemo(() => otherCitations(citedItems(request.note, taskRef, me.handle), request.excerpts), [request, taskRef, me.handle]);
  const messages = cited.filter((item): item is MessageItem => item.kind === "message");
  const others = cited.filter((item): item is OtherItem => item.kind !== "message");
  const read = useQueries({ queries: messages.map((item) => messageQuery(api, item.message)) });
  const reads = new Map<string, MessageDto | null | undefined>(
    messages.map((item, index) => {
      const each = read[index];
      return [item.key, each === undefined || each.isPending ? undefined : (previewedMessage(each.data?.messages, item.message.seq) ?? null)];
    }),
  );
  const prs = useMemo(() => knownPrs(links.data), [links.data]);
  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <Dialog.Portal>
        <Dialog.Backdrop className="fixed inset-0 z-50 bg-ink-950/45 transition-opacity duration-150 data-ending-style:opacity-0 data-starting-style:opacity-0 dark:bg-ink-950/70" />
        <Dialog.Viewport className="fixed inset-x-0 top-[var(--app-offset-top,0px)] z-50 flex h-[var(--app-height,100dvh)] items-stretch justify-center sm:items-center sm:p-4 lg:p-6">
          <Dialog.Popup
            aria-modal="true"
            data-decision-context={taskRef}
            className={`${SURFACE} flex w-full max-w-[56rem] flex-col overflow-hidden sm:max-h-full max-sm:rounded-none max-sm:border-0 max-sm:pt-[var(--safe-top)] max-sm:pb-[var(--safe-bottom)]`}
          >
            <header className="flex shrink-0 items-start gap-3 border-b border-ink-200 px-4 py-3 dark:border-ink-700/80">
              <div className="min-w-0 flex-1">
                <p className={`text-xs ${MUTED}`}>All context for {taskRef}</p>
                <Dialog.Title className="mt-0.5 text-base leading-snug font-semibold tracking-tight break-words sm:text-lg">
                  {task?.title ?? taskRef}
                </Dialog.Title>
              </div>
              <div className="flex shrink-0 flex-wrap items-center justify-end gap-1.5">
                <TaskLink taskRef={taskRef} className={`${OUTLINE_BUTTON} gap-1 px-2 py-1 text-xs max-sm:hidden`}>
                  Open Task<Icon name="next" className="size-3.5" />
                </TaskLink>
                <Dialog.Close aria-label="Close" className={`${ICON_BUTTON} -my-1 -mr-1.5`}>
                  <Icon name="close" />
                </Dialog.Close>
              </div>
            </header>
            <div data-decision-body className="min-h-0 flex-1 overflow-y-auto overscroll-contain bg-ink-50/60 px-3 py-4 sm:px-5 sm:py-5 dark:bg-ink-950/30">
              {task === undefined ? (
                <p className={`text-sm ${MUTED}`}>Loading…</p>
              ) : (
                <Context key={task.waiting_event_id} task={task} request={request} messages={messages} reads={reads} others={others} prs={prs} />
              )}
            </div>
            <Dock taskRef={taskRef} />
          </Dialog.Popup>
        </Dialog.Viewport>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
