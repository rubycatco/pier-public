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
import { GROUP_LABEL, Icon, ICON_BUTTON, OUTLINE_BUTTON, QUESTION_BOX } from "@pier/design/bits";
import { BACKDROP, DIALOG_TITLE, SURFACE } from "@pier/design/kit";

import { previewedMessage } from "../messages/refPreview.ts";
import { askInPlaceOf, asksOf } from "../tasks/asks.ts";
import { statusLabel } from "../tasks/board.ts";
import { citedItems, type CitedItem } from "../tasks/decisionContext.ts";
import { decisionExcerpts, otherCitations } from "../tasks/decisionExcerpts.ts";
import { waitingHeading } from "../tasks/waitingPrompt.ts";
import { mayReply } from "./askActions.ts";
import { CitedMessageCard, CitedOtherCard, ExcerptCards, messageQuery, MUTED } from "./DecisionContextCards.tsx";
import { MessageTime } from "./MessageBody.tsx";
import { RequestText } from "./RequestText.tsx";
import { useSession, useTask } from "./session.ts";
import { TaskLink } from "./TaskLink.tsx";
import { TaskWaitingBox } from "./TaskWaitingBox.tsx";
import { WhoText } from "./Who.tsx";

type MessageItem = Extract<CitedItem, { kind: "message" }>;
type OtherItem = Exclude<CitedItem, { kind: "message" }>;

function Section({ title, count, children }: { readonly title: string; readonly count?: number; readonly children: ReactNode }) {
  return (
    <section aria-label={title} className="flex min-w-0 flex-col gap-2">
      <h3 className={GROUP_LABEL}>
        {title}
        {count !== undefined && <span className="ml-1.5 font-medium text-ink-400 dark:text-ink-500">{count}</span>}
      </h3>
      {children}
    </section>
  );
}

/** Who asks, since when, and the request text. The excerpts follow as individual cards. */
function RequestCard({ task, note }: { readonly task: TaskDto; readonly note: string }) {
  // An approval made only of a quote is still shown whole: `note` is what is left once the quotes are cards.
  const has = task.waiting_on === "approval" ? Boolean(task.waiting_note) : Boolean(note);
  return (
    <div
      data-decision-request={task.ref}
      className={`min-w-0 ${QUESTION_BOX.others}`}
    >
      <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
        <WhoText text={waitingHeading(task)} className="font-semibold text-ink-800 dark:text-ink-100" />
        {task.waiting_since !== null && <MessageTime at={task.waiting_since} />}
      </p>
      {has && (
        <div className="request-prose mt-2 text-[15px]">
          <RequestText task={task} chat text={note} tldr />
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
function Dock({ task, ask }: { readonly task: TaskDto; readonly ask: TaskDto | undefined }) {
  const { me } = useSession();
  if (ask !== undefined && mayReply(ask, me.handle)) return <TaskWaitingBox task={ask} variant="dock" />;
  // What it asks now can be something else, which this view does not show: name only whom it waits for, when that is not the reader.
  const [only, ...others] = asksOf(task);
  const waitsFor = ask ?? (only && others.length === 0 && !mayReply(only, me.handle) ? only : undefined);
  return (
    <footer className="shrink-0 border-t border-hairline px-4 py-3 text-sm">
      <span className={MUTED}>
        {task.status !== "waiting" ? `Nothing waits on you here now: ${statusLabel(task)}.`
          : waitsFor ? `Waiting on ${waitsFor.waiting_for === null ? "someone" : `@${waitsFor.waiting_for}`}, not on you.`
          : "This request no longer waits on you."}
      </span>
    </footer>
  );
}

export interface DecisionContextProps {
  readonly taskRef: string;
  /** The event that asked what this shows: a Task can ask several things. */
  readonly eventId: string | null;
  onClose(): void;
}

export function DecisionContext({ taskRef, eventId, onClose }: DecisionContextProps) {
  const { api, me } = useSession();
  const live = useTask(taskRef).data?.task;
  // The request as it was asked: once it is decided the Task no longer asks it, and the view keeps showing what was
  // decided on (with the Dock saying so) instead of emptying under the reader. Put anew, it shows as it is asked now.
  const [asked, setAsked] = useState<{ readonly task: TaskDto; readonly ask: TaskDto }>();
  const shown = asked?.ask.waiting_event_id ?? eventId;
  const current = live && (asksOf(live).find((ask) => ask.waiting_event_id === shown) ?? (asked && askInPlaceOf(asked.task, asked.ask.waiting_for, live)));
  if (live !== undefined && current !== undefined && live !== asked?.task) setAsked({ task: live, ask: current });
  const task = asked?.ask ?? live;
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
        <Dialog.Backdrop className={BACKDROP} />
        <Dialog.Viewport className="fixed inset-x-0 top-[var(--app-offset-top,0px)] z-50 flex h-[var(--app-height,100dvh)] items-stretch justify-center sm:items-center sm:p-4 lg:p-6">
          <Dialog.Popup
            aria-modal="true"
            data-decision-context={taskRef}
            className={`${SURFACE} flex w-full max-w-[56rem] flex-col overflow-hidden sm:max-h-full max-sm:border-0 max-sm:pt-[var(--safe-top)] max-sm:pb-[var(--safe-bottom)]`}
          >
            <header className="flex shrink-0 items-start gap-3 border-b border-hairline px-4 py-3">
              <div className="min-w-0 flex-1">
                <p className={`text-xs ${MUTED}`}>All context for {taskRef}</p>
                <Dialog.Title className={`${DIALOG_TITLE} mt-0.5`}>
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
            {live !== undefined && <Dock task={live} ask={current} />}
          </Dialog.Popup>
        </Dialog.Viewport>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
