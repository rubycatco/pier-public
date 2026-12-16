import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import type { MessageDto } from "@pier/shared/protocol";

import { ApiError } from "../api/client.ts";
import { addSent, loadEarlier, loadEarlierToUnread, openTimeline, timelineKey } from "../messages/timelineStore.ts";
import { hashForTarget, navigateHash } from "../routes.ts";
import { statusLabel } from "../tasks/board.ts";
import { taskComposer } from "../tasks/waitingPrompt.ts";
import { CHIP, LINK, PRIMARY_BUTTON, TONE, Working } from "./bits.tsx";
import { Composer } from "./Composer.tsx";
import { MessageList } from "./MessageList.tsx";
import { ConversationUsageBadge, useConversationUsageAction } from "./ConversationUsage.tsx";
import type { MenuAction } from "./kit.tsx";
import { ReferencesChip, useReferencesAction } from "./References.tsx";
import { askForMentions } from "../tasks/mentionsFocus.ts";
import { messageOf, useActors, useCompactViewport, useRuns, useSession } from "./session.ts";
import { SidePane } from "./SidePane.tsx";
import { LazyTaskLinksSlot } from "./LazyPanels.tsx";
import { TaskViewSwitch, type TaskView } from "./TaskViewSwitch.tsx";
import { TaskSidebarContext } from "./TaskLink.tsx";
import { TASK_STATUS_TONE, TaskOverview, useTaskActions } from "./TaskPanel.tsx";
import { TaskWaitingBox } from "./TaskWaitingBox.tsx";
import { Wakes } from "./Wakes.tsx";
import { WhoText } from "./Who.tsx";

const report = (error: unknown): void => console.error("Updating the Task conversation failed:", error);

export interface TaskPaneProps {
  readonly taskRef: string;
  readonly backHref: string;
  readonly backLabel: string;
  readonly maximized: boolean;
  /** Hidden while another floating pane (such as a message debug trace) temporarily takes its place. */
  readonly hidden?: boolean;
  /** Intercepts plain left-clicks on `T-n` links inside the Task's overview and workroom messages. */
  readonly onOpenTask?: ((taskRef: string) => void) | undefined;
  readonly onDebug?: ((message: MessageDto, conversationTarget: string, opener?: HTMLElement | null) => void) | undefined;
  readonly debugMessageId?: string | undefined;
  onToggleMaximize(): void;
  onClose(): void;
}

/**
 * A Task opened in the floating right-hand pane above the board or a channel:
 * a slim sticky header (with compact Approve / Decline / Answer actions when the
 * Task waits for the signed-in person), followed by `<TaskOverview>` scrolling
 * naturally inside the workroom's `<MessageList>` and `<Composer>`.
 */
export function TaskPane({
  taskRef,
  backHref,
  backLabel,
  maximized,
  hidden = false,
  onOpenTask,
  onDebug,
  debugMessageId,
  onToggleMaximize,
  onClose,
}: TaskPaneProps) {
  const { api, me } = useSession();
  const queries = useQueryClient();
  const upperRef = taskRef.toUpperCase();
  const actions = useTaskActions(upperRef);
  // Conversation or Flow (T-250); a Task opened anew starts on its conversation.
  const [view, setView] = useState<{ readonly ref: string; readonly view: TaskView }>({ ref: upperRef, view: "conversation" });
  const shown: TaskView = view.ref === upperRef ? view.view : "conversation";
  const {
    task,
    busy,
    mayDecide,
    answerable,
    deciding,
    note,
    asking,
    liveActivity,
    setDeciding,
    setNote,
    change,
  } = actions;
  const [askOpen, setAskOpen] = useState(false);
  const overviewTitleRef = useRef<HTMLParagraphElement>(null);
  const [titleScrolledOut, setTitleScrolledOut] = useState(false);

  const actorList = useActors().data?.actors;
  const actors = useMemo(() => new Map(actorList?.map((actor) => [actor.id, actor])), [actorList]);
  const runs = useRuns().data?.runs ?? [];

  const timeline = useQuery({
    queryKey: timelineKey(upperRef),
    queryFn: () => openTimeline(api, upperRef),
    staleTime: Infinity,
    gcTime: 0,
  });

  const conversationId = timeline.data?.conversation?.id;
  const workingRuns = runs.filter((run) => run.status !== "idle" && conversationId !== undefined && run.conversation?.id === conversationId);
  const workingLabel =
    liveActivity !== null
      ? `@${liveActivity.agentHandle}`
      : workingRuns.length > 0
        ? workingRuns.map((run) => `@${run.agent_handle}`).join(", ")
        : undefined;

  const readAtOpen = timeline.data?.readSeqAtOpen ?? 0;
  const markedSeq = useRef(0);
  const onSeen = useCallback(
    (seen: number): Promise<void> => {
      const before = Math.max(markedSeq.current, readAtOpen);
      if (seen <= before) return Promise.resolve();
      markedSeq.current = seen;
      return api.markRead(upperRef, seen).then(
        () => {
          void queries.invalidateQueries({ queryKey: ["inbox"] });
        },
        (error: unknown) => {
          if (markedSeq.current === seen) markedSeq.current = before;
          report(error);
          throw error;
        },
      );
    },
    [api, queries, upperRef, readAtOpen],
  );

  const onLoadEarlier = useCallback(() => loadEarlier(api, queries, upperRef), [api, queries, upperRef]);
  const onLoadToUnread = useCallback(() => loadEarlierToUnread(api, queries, upperRef), [api, queries, upperRef]);

  const onSend = async (content: string, idempotencyKey: string): Promise<void> => {
    const { message } = await api.send(upperRef, content, idempotencyKey);
    void addSent(api, queries, upperRef, message).catch(report);
    void queries.invalidateQueries({ queryKey: ["inbox"] });
  };

  const onDebugWorkroom = useMemo(
    () =>
      onDebug === undefined
        ? undefined
        : (message: MessageDto, opener?: HTMLElement | null): void => onDebug(message, upperRef, opener),
    [onDebug, upperRef],
  );

  const showWaitingBanner =
    task !== undefined &&
    task.status === "waiting" &&
    !asking &&
    (task.waiting_note !== null || mayDecide || answerable);
  const hasTimeline = timeline.data !== undefined;

  // Reveal a single-line truncated title in the sticky header once the full title in TaskOverview scrolls out of view.
  useEffect(() => {
    const element = overviewTitleRef.current;
    if (hidden || element === null || typeof IntersectionObserver === "undefined") {
      setTitleScrolledOut(false);
      return;
    }
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry !== undefined) setTitleScrolledOut(!entry.isIntersecting);
      },
      { threshold: 0.1 },
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, [task?.id, hasTimeline, hidden, mayDecide, answerable, shown]);

  // A phone's header keeps back, the Task, its status, More and close; the rest is in More (T-853).
  const phone = useCompactViewport();
  const showMentions = useCallback(() => {
    askForMentions(upperRef);
    setView({ ref: upperRef, view: "links" });
  }, [upperRef]);
  const refsMore = useReferencesAction(task?.ref ?? upperRef, phone && task !== undefined, showMentions);
  const usageMore = useConversationUsageAction(conversationId, phone);
  const more: MenuAction[] = [];
  if (refsMore.action) more.push(refsMore.action);
  if (usageMore.action) more.push(usageMore.action);
  more.push({ label: `Open ${upperRef} as a full page`, onSelect: () => navigateHash(hashForTarget(upperRef)) });

  return (
    <SidePane
      ariaLabel={`Task ${upperRef}`}
      title={upperRef}
      subtitle={
        task !== undefined ? (
          <>
            <span className={`${CHIP} min-w-0 ${asking ? TONE.sea : TASK_STATUS_TONE[task.status]}`}>
              <WhoText text={statusLabel(task)} className="min-w-0 truncate" />
            </span>
            <ReferencesChip refText={task.ref} compact enabled={!phone} onOpen={showMentions} />
            <ConversationUsageBadge conversationId={phone ? undefined : conversationId} />
          </>
        ) : undefined
      }
      headerExtra={
        <>
          {workingLabel !== undefined && (
            <p className="mr-1.5 flex items-center gap-1.5 text-xs text-ink-500">
              <Working label={`${workingLabel} is working on ${upperRef}`} />
              <span className="hidden sm:inline">{workingLabel}</span>
            </p>
          )}
          {!phone && (
            <a
              href={hashForTarget(upperRef)}
              aria-label={`Open ${upperRef} as a full page`}
              className={`mr-1 text-xs ${LINK}`}
            >
              Open
            </a>
          )}
        </>
      }
      more={phone ? more : undefined}
      backHref={backHref}
      backLabel={backLabel}
      maximized={maximized}
      maximizeLabel={`Maximize ${upperRef}`}
      restoreLabel={`Restore ${upperRef} width`}
      closeLabel={`Close ${upperRef}`}
      hidden={hidden}
      onToggleMaximize={onToggleMaximize}
      onClose={onClose}
    >
      {usageMore.dialog}
      {task !== undefined && !mayDecide && !answerable && titleScrolledOut && (
        <p
          title={task.title}
          className="shrink-0 truncate border-b border-ink-200/80 bg-ink-50/50 px-4 py-1.5 text-xs font-medium text-ink-700 dark:border-ink-800 dark:bg-ink-900/50 dark:text-ink-300"
        >
          {task.title}
        </p>
      )}
      {showWaitingBanner && task !== undefined && (
        <TaskWaitingBox
          task={task}
          asking={false}
          mayDecide={mayDecide}
          answerable={answerable}
          deciding={deciding}
          note={note}
          busy={busy}
          hidden={hidden}
          setDeciding={setDeciding}
          setNote={setNote}
          onSubmitDecision={(choice) => void change(choice)}
          variant="banner"
        />
      )}
      <div className="flex shrink-0 border-b border-ink-200 px-4 py-1.5 dark:border-ink-800">
        <TaskViewSwitch taskRef={upperRef} view={shown} onChange={(next) => setView({ ref: upperRef, view: next })} />
      </div>
      <TaskSidebarContext value={onOpenTask}>
        {shown === "links" ? (
          <LazyTaskLinksSlot center={upperRef} inSidebar />
        ) : timeline.data !== undefined ? (
          <>
            <MessageList
              timeline={timeline.data}
              title={upperRef}
              myId={me.id}
              actors={actors}
              onLoadEarlier={onLoadEarlier}
              onLoadToUnread={onLoadToUnread}
              onSeen={onSeen}
              top={
                task === undefined ? undefined : (
                  <TaskOverview
                    actions={actions}
                    askOpen={askOpen}
                    onToggleAsk={() => setAskOpen((now) => !now)}
                    onCloseAsk={() => setAskOpen(false)}
                    inSidebar
                    hidden={hidden}
                    titleRef={overviewTitleRef}
                  />
                )
              }
              onDebug={onDebugWorkroom}
              debugMessageId={debugMessageId}
            />
            {timeline.data.conversation !== undefined && <Wakes target={upperRef} />}
            <Composer {...taskComposer(task, me.handle, upperRef)} target={upperRef} autoFocus={false} onSend={onSend} />
          </>
        ) : timeline.error === null ? (
          <p className="m-auto text-sm text-ink-500">Loading…</p>
        ) : (
          <div className="m-auto flex flex-col items-center gap-3 p-4 text-center">
            <p role="alert" className="text-sm text-red-700 dark:text-red-400">
              {timeline.error instanceof ApiError && timeline.error.code === "CONVERSATION_NOT_FOUND"
                ? `There is no Task ${upperRef}, or you cannot see it.`
                : messageOf(timeline.error)}
            </p>
            <button type="button" className={PRIMARY_BUTTON} onClick={() => void timeline.refetch()}>
              Try again
            </button>
          </div>
        )}
      </TaskSidebarContext>
    </SidePane>
  );
}
