import { useQuery } from "@tanstack/react-query";
import { useMemo, useRef, useState } from "react";

import type { MessageDto } from "@pier/shared/protocol";

import { ApiError } from "../api/client.ts";
import {
  conversationChoices,
  formatTraceTime,
  groupMessageTraces,
  resolveEventConversationLink,
  type AgentTraceGroup,
  type ConversationHint,
  type TimelineTraceItem,
} from "../debug/traces.ts";
import { hashForDebug, hashForTarget } from "../routes.ts";
import { formatFullDateTime } from "../time.ts";
import { AgentTag, ALERT, Avatar, CHIP, formatTime, LINK, PRIMARY_BUTTON, QUIET_BUTTON, TONE } from "./bits.tsx";
import { messageOf, useActors, useChannels, useDisplayTimeZone, useDocs, useInbox, useRuns, useSession, useTasks } from "./session.ts";
import { SidePane } from "./SidePane.tsx";
import { Who } from "./Who.tsx";

export interface MessageTraceTarget {
  readonly messageId: string;
  /** Available when opened directly from a conversation's message list. */
  readonly preview?: MessageDto | undefined;
  /** Verified `{ conversationId, target }` pair from the conversation list that opened this event. */
  readonly conversationHint?: ConversationHint | undefined;
}

export interface MessageTracePaneProps {
  readonly target: MessageTraceTarget;
  readonly maximized: boolean;
  onToggleMaximize(): void;
  onClose(): void;
}

/**
 * Right sidebar showing what one message or event triggered: grouped by agent,
 * with plain-English step and reason descriptions, clickable Runs, and delivery
 * links (`given_to_turn_end_id`) pointing to the turn that settled each delivery.
 */
export function MessageTracePane({ target, maximized, onToggleMaximize, onClose }: MessageTracePaneProps) {
  const { api } = useSession();
  const actors = useActors().data?.actors;
  const channels = useChannels().data?.channels ?? [];
  const inbox = useInbox().data?.entries ?? [];
  const openTasks = useTasks("open").data?.tasks ?? [];
  const closedTasks = useTasks("closed").data?.tasks ?? [];
  const docs = useDocs().data?.docs ?? [];
  const liveRuns = useRuns().data?.runs ?? [];
  const [highlightedId, setHighlightedId] = useState<string | undefined>();
  const stepElements = useRef(new Map<string, HTMLLIElement>());

  const traceQuery = useQuery({
    queryKey: ["debug", "message", target.messageId],
    queryFn: () => api.messageTrace(target.messageId),
  });

  const data = traceQuery.data;
  const seq = target.preview?.conv_seq ?? data?.message.conv_seq;
  const messageConversationId = data?.message.conversation_id ?? target.preview?.conversation_id;
  const knownTargets = useMemo(() => {
    const choices = conversationChoices({
      channels,
      inbox,
      tasks: [...openTasks, ...closedTasks],
      docs,
      runs: liveRuns,
      traces: data?.traces ?? [],
    });
    return new Map(choices.map((choice) => [choice.id, choice.label]));
  }, [channels, inbox, openTasks, closedTasks, docs, liveRuns, data]);

  const conversationLink = useMemo(
    () =>
      resolveEventConversationLink({
        messageConversationId,
        hint: target.conversationHint,
        traces: data?.traces ?? [],
        knownTargets,
      }),
    [messageConversationId, target.conversationHint, data, knownTargets],
  );

  const { effective: displayTimeZone } = useDisplayTimeZone();
  const groups = useMemo(
    () =>
      data === undefined ? [] : groupMessageTraces(data.traces, (iso) => formatTraceTime(iso, undefined, displayTimeZone)),
    [data, displayTimeZone],
  );

  const jumpToStep = (traceId: string): void => {
    setHighlightedId(traceId);
    stepElements.current.get(traceId)?.scrollIntoView({ behavior: "smooth", block: "nearest" });
  };

  return (
    <SidePane
      ariaLabel={seq === undefined ? "Debug wake timeline for this event" : `Debug wake timeline for event ${seq}`}
      title="Debug · This event"
      subtitle={
        <span className="flex min-w-0 items-center gap-1.5 text-xs text-ink-500">
          {seq !== undefined && <span className="font-mono">[{seq}]</span>}
          {conversationLink !== undefined && (
            <a href={hashForTarget(conversationLink.target)} className={`truncate ${LINK}`}>
              {conversationLink.label}
            </a>
          )}
        </span>
      }
      headerExtra={
        <button
          type="button"
          className={`${QUIET_BUTTON} px-1.5 py-0.5 text-xs`}
          disabled={traceQuery.isFetching}
          onClick={() => void traceQuery.refetch()}
        >
          {traceQuery.isFetching ? "Reading…" : "Reload"}
        </button>
      }
      backLabel="Back from event wake timeline"
      maximized={maximized}
      maximizeLabel="Maximize debug timeline"
      restoreLabel="Restore debug timeline width"
      closeLabel="Close debug timeline"
      escapeTier="overlay"
      onToggleMaximize={onToggleMaximize}
      onClose={onClose}
    >
      <div className="min-h-0 flex-1 overflow-y-auto">
        <EventSummary preview={target.preview} seq={seq} messageId={target.messageId} />

        {data === undefined ? (
          traceQuery.error === null ? (
            <p className="p-4 text-sm text-ink-500">Loading wake timeline…</p>
          ) : (
            <div className="flex flex-col items-start gap-2.5 p-4">
              <p role="alert" className={ALERT}>
                {traceQuery.error instanceof ApiError && traceQuery.error.code === "NOT_FOUND"
                  ? "This event was not found, or you cannot see its conversation."
                  : messageOf(traceQuery.error)}
              </p>
              <button type="button" className={PRIMARY_BUTTON} onClick={() => void traceQuery.refetch()}>
                Try again
              </button>
            </div>
          )
        ) : groups.length === 0 ? (
          <div className="px-4 py-6">
            <p className="rounded-xl bg-ink-100/75 px-4 py-5 text-center text-sm text-ink-600 dark:bg-ink-800/60 dark:text-ink-300">
              No wake trace recorded for this event (or it is older than 7 days).
            </p>
          </div>
        ) : (
          <div className="space-y-4 px-4 py-3">
            {groups.map((group) => (
              <AgentGroupSection
                key={group.agentHandle ?? "__broadcast__"}
                group={group}
                portrait={actors?.find((actor) => actor.handle === group.agentHandle)?.avatar_seed}
                highlightedId={highlightedId}
                onHoverStep={setHighlightedId}
                onJumpToStep={jumpToStep}
                registerStep={(traceId, node) => {
                  if (node === null) stepElements.current.delete(traceId);
                  else stepElements.current.set(traceId, node);
                }}
              />
            ))}
          </div>
        )}

        <p className="border-t border-ink-200 px-4 py-3 text-xs text-ink-500 dark:border-ink-800">
          Records are kept for 7 days. Missing &ldquo;Received by runtime&rdquo; or turn numbers is normal when a long message&rsquo;s body was omitted for CLI reading or when the Run ran on an older daemon.
        </p>
      </div>
    </SidePane>
  );
}

function EventSummary({
  preview,
  seq,
  messageId,
}: {
  readonly preview: MessageDto | undefined;
  readonly seq: number | undefined;
  readonly messageId: string;
}) {
  return (
    <div className="border-b border-ink-200 bg-ink-50/70 px-4 py-3 dark:border-ink-800 dark:bg-ink-900/50">
      {preview !== undefined ? (
        <>
          <p className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-ink-500">
            <Who handle={preview.sender_handle} className="font-medium text-ink-800 dark:text-ink-200" />
            {preview.kind !== "chat" && <span className={`${CHIP} ${TONE.neutral}`}>{preview.kind}</span>}
            <time dateTime={preview.created_at}>{formatTime(preview.created_at)}</time>
            <span className="font-mono text-ink-400">[{preview.conv_seq}]</span>
          </p>
          <p className="mt-1.5 line-clamp-3 text-sm leading-relaxed break-words whitespace-pre-wrap text-ink-900 dark:text-ink-100">{preview.content}</p>
        </>
      ) : (
        <p className="flex flex-wrap items-center gap-2 text-xs text-ink-500">
          <span className="font-medium text-ink-800 dark:text-ink-200">{seq === undefined ? "Selected event" : `Event [${seq}]`}</span>
          <code className="font-mono text-[11px] text-ink-400">{messageId.slice(0, 8)}</code>
        </p>
      )}
      <p className="mt-2 text-xs leading-relaxed text-ink-500 dark:text-ink-400">
        Wake timeline for this event only. Separate Task or scheduled wake events have their own timelines.
      </p>
    </div>
  );
}

function AgentGroupSection({
  portrait,
  group,
  highlightedId,
  onHoverStep,
  onJumpToStep,
  registerStep,
}: {
  readonly group: AgentTraceGroup;
  readonly portrait: string | null | undefined;
  readonly highlightedId: string | undefined;
  onHoverStep(traceId: string | undefined): void;
  onJumpToStep(traceId: string): void;
  registerStep(traceId: string, element: HTMLLIElement | null): void;
}) {
  const { agentHandle, noticeOnly, items } = group;
  return (
    <section
      aria-label={agentHandle === null ? "No agent woken" : `Wake timeline for @${agentHandle}`}
      className="rounded-lg border border-ink-200 bg-white shadow-xs dark:border-ink-800 dark:bg-ink-900"
    >
      <div className="flex flex-wrap items-center gap-2 border-b border-ink-200 px-3 py-2 dark:border-ink-800">
        {agentHandle !== null ? (
          <>
            <Avatar handle={agentHandle} agent size="small" seed={portrait} />
            <span className="min-w-0 text-sm font-semibold break-words">@{agentHandle}</span>
            <AgentTag />
            {noticeOnly && <span className={`${CHIP} ${TONE.neutral}`}>Inbox notice only</span>}
            <a href={hashForDebug({ agent: agentHandle })} className={`ml-auto text-xs ${LINK}`}>
              Agent stream
            </a>
          </>
        ) : (
          <span className="text-sm font-semibold text-ink-700 dark:text-ink-200">No agent woken</span>
        )}
      </div>

      <ol className="divide-y divide-ink-100 dark:divide-ink-800">
        {items.map((item) => (
          <StepRow
            key={item.trace.id}
            item={item}
            highlighted={highlightedId === item.trace.id}
            onHoverStep={onHoverStep}
            onJumpToStep={onJumpToStep}
            registerStep={registerStep}
          />
        ))}
      </ol>
    </section>
  );
}

function StepRow({
  item,
  highlighted,
  onHoverStep,
  onJumpToStep,
  registerStep,
}: {
  readonly item: TimelineTraceItem;
  readonly highlighted: boolean;
  onHoverStep(traceId: string | undefined): void;
  onJumpToStep(traceId: string): void;
  registerStep(traceId: string, element: HTMLLIElement | null): void;
}) {
  const { effective: displayTimeZone } = useDisplayTimeZone();
  const { trace, described, settledTurn, receivedDeliveries } = item;
  return (
    <li
      ref={(node) => registerStep(trace.id, node)}
      className={`px-3 py-2.5 transition-colors ${
        highlighted ? "bg-signal-50 ring-1 ring-signal-400/60 ring-inset dark:bg-signal-900/30" : ""
      }`}
    >
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className={`${CHIP} ${TONE[described.tone]}`}>{described.chip}</span>
        {trace.run_id !== null && described.runLabel !== null && (
          <a
            href={hashForDebug({ runId: trace.run_id })}
            title={`Open Run ${trace.run_id}`}
            className={`font-mono text-xs ${LINK}`}
          >
            {described.runLabel}
          </a>
        )}
        <time
          dateTime={trace.at}
          title={formatFullDateTime(trace.at, displayTimeZone)}
          className="ml-auto font-mono text-[11px] text-ink-400 tabular-nums"
        >
          {formatTraceTime(trace.at, undefined, displayTimeZone)}
        </time>
      </div>

      <p className="mt-1 text-xs leading-relaxed break-words text-ink-700 dark:text-ink-300">{described.summary}</p>

      {(described.facts.length > 0 || settledTurn !== undefined || receivedDeliveries.length > 0) && (
        <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[11px] text-ink-500">
          {described.facts.map((fact) => (
            <span key={fact} className="max-w-full rounded bg-ink-100 px-1.5 py-0.5 font-mono break-words dark:bg-ink-800">
              {fact}
            </span>
          ))}

          {settledTurn !== undefined &&
            (settledTurn.kind === "settled" ? (
              <button
                type="button"
                className={`${CHIP} ${TONE[settledTurn.tone]} cursor-pointer hover:ring-2`}
                onMouseEnter={() => onHoverStep(settledTurn.turnEndId)}
                onMouseLeave={() => onHoverStep(undefined)}
                onFocus={() => onHoverStep(settledTurn.turnEndId)}
                onBlur={() => onHoverStep(undefined)}
                onClick={() => onJumpToStep(settledTurn.turnEndId)}
              >
                → {settledTurn.label}
              </button>
            ) : (
              <span className={`${CHIP} ${settledTurn.kind === "unsettled_ended" ? TONE.amber : TONE.neutral}`}>
                → {settledTurn.label}
              </span>
            ))}

          {receivedDeliveries.map((delivery) => (
            <button
              key={delivery.traceId}
              type="button"
              className={`${CHIP} ${TONE.sea} cursor-pointer hover:ring-2`}
              onMouseEnter={() => onHoverStep(delivery.traceId)}
              onMouseLeave={() => onHoverStep(undefined)}
              onFocus={() => onHoverStep(delivery.traceId)}
              onBlur={() => onHoverStep(undefined)}
              onClick={() => onJumpToStep(delivery.traceId)}
            >
              ← Received {delivery.label}
            </button>
          ))}
        </div>
      )}
    </li>
  );
}
