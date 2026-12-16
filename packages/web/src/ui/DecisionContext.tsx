/**
 * "All context" for a request (T-691): a near-full-screen view over the page with everything needed to approve,
 * decline or answer it. The request whole; each message, Task, Doc section and pull request it cites, opened
 * (`DecisionContextCards.tsx`); where the Task is now and what it connects to (the Map's parts, T-679); and the same
 * controls as the card, docked at the bottom, so the decision is made without going back.
 *
 * Side by side (T-691, the owner's pick): what is asked and cited on the left, the Task's place on the right; a
 * narrow screen reads them top to bottom.
 */

import { Dialog } from "@base-ui/react/dialog";
import { useQueries, useQuery } from "@tanstack/react-query";
import { useMemo, useState, type ReactNode } from "react";

import type { LinkPrDto, MessageDto, TaskDto } from "@pier/shared/protocol";

import { Markdown } from "../messages/Markdown.tsx";
import { previewedMessage } from "../messages/refPreview.ts";
import { statusLabel } from "../tasks/board.ts";
import { citedItems, type CitedItem } from "../tasks/decisionContext.ts";
import { linkStory } from "../tasks/linkStory.ts";
import { waitingHeading } from "../tasks/waitingPrompt.ts";
import { ICON_BUTTON, Icon, OUTLINE_BUTTON } from "./bits.tsx";
import { CitedMessageCard, CitedOtherCard, messageQuery, MUTED, SECTION_TITLE } from "./DecisionContextCards.tsx";
import { SURFACE } from "./kit.tsx";
import { StoryMap, StoryMentions, type Produced } from "./LinkStoryMap.tsx";
import { MessageTime } from "./MessageBody.tsx";
import { useSession, useTask } from "./session.ts";
import { TaskLink } from "./TaskLink.tsx";
import { useTaskActions } from "./TaskPanel.tsx";
import { TaskNow } from "./TaskNow.tsx";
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

/** The request itself, whole: who asks, since when, and its text. */
function RequestCard({ task }: { readonly task: TaskDto }) {
  return (
    <div
      data-decision-request={task.ref}
      className="min-w-0 rounded-xl bg-signal-50/60 px-4 py-3 ring-1 ring-signal-600/25 ring-inset dark:bg-signal-950/35 dark:ring-signal-400/30"
    >
      <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
        <WhoText text={waitingHeading(task)} className="font-semibold text-signal-800 dark:text-signal-200" />
        {task.waiting_since !== null && <MessageTime at={task.waiting_since} />}
      </p>
      {task.waiting_note !== null && (
        <div className="request-prose mt-2 text-[15px]">
          <Markdown text={task.waiting_note} tldr />
        </div>
      )}
    </div>
  );
}

/** What the Task links to, as its Map draws it, without the Map's folds. */
function Connections({ taskRef, task, links }: { readonly taskRef: string; readonly task: TaskDto; readonly links: ReturnType<typeof useLinks> }) {
  if (links.data === undefined) return <p className={`text-sm ${MUTED}`}>{links.error === null ? "Loading…" : "The links could not be read."}</p>;
  const story = linkStory(links.data);
  const middle = story.center;
  const produced: Produced | undefined =
    middle?.kind === "task" ? { prs: middle.prs, result: task.result?.summary.split("\n").find((line) => line.trim() !== "") ?? null } : undefined;
  return (
    <div data-decision-map={taskRef} className="flex min-w-0 flex-col gap-4">
      <StoryMap story={story} produced={produced} centerKind="task" />
      <StoryMentions story={story} centerKind="task" />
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

function SideBySide({
  task,
  messages,
  reads,
  others,
  prs,
  links,
}: {
  readonly task: TaskDto;
  readonly messages: readonly MessageItem[];
  readonly reads: ReadonlyMap<string, MessageDto | null | undefined>;
  readonly others: readonly OtherItem[];
  readonly prs: ReadonlyMap<string, LinkPrDto>;
  readonly links: ReturnType<typeof useLinks>;
}) {
  const cited = messages.length + others.length;
  return (
    <div className="grid min-w-0 gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(20rem,28rem)] xl:grid-cols-[minmax(0,1fr)_minmax(24rem,34rem)]">
      <div className="flex min-w-0 flex-col gap-5">
        <Section title="The request">
          <RequestCard task={task} />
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
      <aside className="flex min-w-0 flex-col gap-5 lg:sticky lg:top-0 lg:self-start">
        <Section title="Where it is now">
          <TaskNow taskRef={task.ref} inSidebar />
        </Section>
        <Section title="How it connects">
          <Connections taskRef={task.ref} task={task} links={links} />
        </Section>
      </aside>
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
  if (live !== undefined && live.status === "waiting" && live.waiting_note !== null && live !== asked) setAsked(live);
  const task = asked ?? live;
  const links = useLinks(taskRef);
  const cited = useMemo(() => (task?.waiting_note == null ? [] : citedItems(task.waiting_note, task.ref, me.handle)), [task?.waiting_note, task?.ref, me.handle]);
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
        <Dialog.Viewport className="fixed inset-x-0 top-[var(--app-offset-top,0px)] z-50 flex h-[var(--app-height,100dvh)] items-stretch justify-center sm:p-4 lg:p-6">
          <Dialog.Popup
            aria-modal="true"
            data-decision-context={taskRef}
            className={`${SURFACE} flex w-full max-w-[100rem] flex-col overflow-hidden max-sm:rounded-none max-sm:border-0 max-sm:pt-[var(--safe-top)] max-sm:pb-[var(--safe-bottom)]`}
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
            <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain bg-ink-50/60 px-3 py-4 sm:px-5 sm:py-5 dark:bg-ink-950/30">
              {task === undefined ? (
                <p className={`text-sm ${MUTED}`}>Loading…</p>
              ) : (
                <SideBySide task={task} messages={messages} reads={reads} others={others} prs={prs} links={links} />
              )}
            </div>
            <Dock taskRef={taskRef} />
          </Dialog.Popup>
        </Dialog.Viewport>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
