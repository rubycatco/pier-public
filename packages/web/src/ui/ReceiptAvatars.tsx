import { Popover } from "@base-ui/react/popover";
import { skipToken, useQuery } from "@tanstack/react-query";
import { useCallback, useContext, useMemo, useState, type ReactNode } from "react";

import type { MessageDto, ReceiptDto } from "@pier/shared/protocol";
import { Icon, LINK, MESSAGE_ROW } from "@pier/design/bits";
import { POP, SURFACE } from "@pier/design/kit";

import {
  broadcastDecision,
  candidateRuns,
  deliverySummary,
  describeReceiptAvatars,
  formatInlineReceiptTitle,
  needsBroadcastTrace,
  onlyThinking,
  receiptAvatars,
  runsThinkingOn,
  thinkingInThread,
  type ReceiptAvatar,
} from "../messages/receipts.ts";
import { busyPlaceName, receiptWaits, type ReceiptWait } from "../messages/receiptWaits.ts";
import { LIVE_QUERY_STALE_TIME } from "../sync/queryRefresh.ts";
import { Avatar } from "./Avatar.tsx";
import { formatTime } from "../time.ts";
import { BusyPlace, BusyWaitNote } from "./BusyWaitNote.tsx";
import { useEscapeLayer } from "./KeyboardShortcuts.tsx";
import { createLazyComponent, LazySlot } from "./LazySlot.tsx";
import { useActors, useDisplayTimeZone, useRuns, useSession } from "./session.ts";
import { ThreadSidebarContext } from "./TaskLink.tsx";

// The live transcript loads only when a thinking avatar is opened.
const LazyReceiptRunCard = createLazyComponent(async () => (await import("./ReceiptRunCard.tsx")).ReceiptRunCard);

/** Stop following workspace-wide trace events once the answer is in. */
export function useUnwokenMessage(candidate: MessageDto | undefined): string | undefined {
  const { api, me } = useSession();
  const message = me.kind === "human" && me.role === "owner" ? candidate : undefined;
  const trace = useQuery({
    queryKey: ["debug", "message", message?.id],
    queryFn: message === undefined ? skipToken : () => api.messageTrace(message.id),
    enabled: ({ state }) => message !== undefined && state.status !== "error" && needsBroadcastTrace(message, state.data, Date.now()),
    staleTime: LIVE_QUERY_STALE_TIME,
  });
  return message && trace.isSuccess && broadcastDecision(message.id, trace.data) === "noWake" ? message.id : undefined;
}

/**
 * The latest own message has a receipt summary on a channel or small avatars elsewhere. Each avatar has a check
 * mark once received or read, and greyed with a spinner while a turn that was given this message is at work (T-934).
 * A recipient at work in the message's thread is thinking too (T-948). Hovering or tapping a thinking avatar opens
 * that Run's live transcript. Only the owner, who may read traces and
 * transcripts, ever sees `thinking`; the trace is read only while a recipient has a Run at work in the conversation.
 * While the message's one recipient waits for a Run, the reason stands here on one line, cut short where it does not
 * fit, with a link to where the agent is busy (T-1756). Not in a Task, whose panel gives it above the messages.
 */
export function ReceiptAvatars({
  message,
  receipts,
  threadRunIds,
  thinkingOnly,
  onDetails,
  children,
}: {
  /** Channel bylines use a count that opens details. Keep live transcript buttons beside it. */
  readonly onDetails?: ((opener: HTMLElement) => void) | undefined;
  readonly message: Pick<MessageDto, "id" | "conversation_id">;
  readonly receipts: readonly ReceiptDto[];
  /** Show nobody but who is thinking, or of these handles only who is: they have answered (T-2149). */
  readonly thinkingOnly: boolean | ReadonlySet<string>;
  /** What more there is to say of these recipients; shown only with them. */
  readonly children?: ReactNode;
  /** By handle, Runs at work in the thread under the message; recipients among them show as thinking (T-948). */
  readonly threadRunIds?: ReadonlyMap<string, string> | undefined;
}) {
  const { api, me } = useSession();
  const owner = me.kind === "human" && me.role === "owner";
  const live = useRuns().data;
  const runs = live?.runs;
  const candidates = useMemo(
    () => (owner && runs !== undefined ? candidateRuns(receipts, runs, message.conversation_id) : []),
    [owner, runs, receipts, message.conversation_id],
  );
  // Refreshed on `trace:new` with the other `debug` queries, only while enabled.
  const trace = useQuery({
    queryKey: ["debug", "message", message.id],
    queryFn: () => api.messageTrace(message.id),
    enabled: candidates.length > 0,
    staleTime: LIVE_QUERY_STALE_TIME,
  });
  const { effective: displayTimeZone } = useDisplayTimeZone();
  const waits = useMemo(
    () => receiptWaits(receipts, message.conversation_id, live, (iso) => formatTime(iso, undefined, displayTimeZone)),
    [receipts, message.conversation_id, live, displayTimeZone],
  );
  const avatars = useMemo(() => {
    const inThread = owner ? thinkingInThread(receipts, threadRunIds) : new Map<string, string>();
    const onMessage = runsThinkingOn(candidates.length > 0 ? trace.data : undefined, candidates);
    return receiptAvatars(receipts, new Map([...inThread, ...onMessage]), thinkingOnly, waits);
  }, [owner, receipts, threadRunIds, candidates, trace.data, thinkingOnly, waits]);
  const title = useMemo(
    () => formatInlineReceiptTitle(receipts, (iso) => formatTime(iso, undefined, displayTimeZone), waits),
    [receipts, displayTimeZone, waits],
  );
  const channel = useContext(ThreadSidebarContext)?.channel;
  const seeds = useActors().data?.actors;
  const seedOf = (actorId: string) => seeds?.find((actor) => actor.id === actorId)?.avatar_seed;

  if (avatars.length === 0) return null;
  const awaited = receipts.filter(({ handle }) => !onlyThinking(thinkingOnly, handle));
  const only = awaited.length === 1 ? waits.get(awaited[0]!.handle) : undefined;
  const wait = only?.inTask ? undefined : only;
  const place = wait?.target ? busyPlaceName(wait.target, channel) : undefined;
  const delivery = onDetails && !thinkingOnly ? deliverySummary(receipts, wait) : undefined;
  const visible = delivery ? avatars.filter(({ state }) => state === "thinking") : avatars;
  return (
    <span
      data-message-receipts="inline"
      role="group"
      aria-label={describeReceiptAvatars(avatars)}
      title={title}
      className={`${wait ? "flex min-w-24 flex-1 basis-0" : "inline-flex min-w-0 flex-wrap"} items-center gap-x-[7px] gap-y-1`}
    >
      {delivery && onDetails && (
        <button type="button" data-receipt-summary aria-haspopup="dialog" className={`${MESSAGE_ROW.receipt} min-w-0`}
          onClick={(event) => onDetails(event.currentTarget)}>
          <Icon name={delivery.complete ? "check" : "clock"} monochrome className={`size-3 shrink-0 ${delivery.complete ? "text-emerald-700 dark:text-emerald-300" : ""}`} />
          <span className="truncate text-[11px] tabular-nums">{delivery.label}</span>
          <span className="sr-only">{place && ` ${place}`}, view receipts</span>
        </button>
      )}
      {visible.map((avatar) =>
        avatar.state === "thinking" && avatar.runId !== undefined ? (
          <ThinkingAvatar key={avatar.actorId} avatar={avatar} runId={avatar.runId} seed={seedOf(avatar.actorId)} />
        ) : (
          <span
            key={avatar.actorId}
            data-receipt-avatar={avatar.handle}
            data-receipt-state={avatar.state}
            title={avatar.label}
            className="relative inline-flex"
          >
            <span className={`inline-flex ${avatar.state === "pending" ? "opacity-35 grayscale" : ""}`}>
              <Avatar handle={avatar.handle} agent={avatar.kind === "agent"} size="icon" seed={seedOf(avatar.actorId)} />
            </span>
            {avatar.state !== "pending" && <ReadBadge />}
          </span>
        ),
      )}
      {wait && !delivery && <span className="truncate text-[11px] text-ink-600 dark:text-ink-300">{wait.label}</span>}
      {/* On a narrow line the name of the place gives way before the words do. */}
      {wait?.target && (
        <BusyPlace target={wait.target} title={wait.text} className={`-ml-1 min-w-8 shrink-[9999] truncate text-[11px] ${LINK}`}>{place}</BusyPlace>
      )}
      {children}
    </span>
  );
}

/** Under the reader's own message, once the server has recorded that it woke nobody (`useUnwokenMessage`). */
export function UnwokenHint() {
  return (
    <p role="status" className="mt-1 text-xs leading-4 text-ink-600 dark:text-ink-400">
      No agent was woken. Mention one with @.
    </p>
  );
}

/** Under a recipient in the details: why the message has not reached it, if the live Runs say (T-1756). */
export function ReceiptWaitLine({
  receipt,
  conversationId,
  onFollow,
}: {
  readonly receipt: Pick<ReceiptDto, "handle" | "state">;
  readonly conversationId: string;
  /** Runs as the link to where the agent is busy is followed. */
  onFollow(): void;
}) {
  const live = useRuns().data;
  const { effective: displayTimeZone } = useDisplayTimeZone();
  const wait: ReceiptWait | undefined = receiptWaits([receipt], conversationId, live, (iso) => formatTime(iso, undefined, displayTimeZone)).get(receipt.handle);
  if (wait === undefined) return null;
  return (
    <p className="basis-full text-xs break-words text-ink-600 dark:text-ink-300">
      {wait.busy ? <BusyWaitNote target={wait.target} onFollow={onFollow} /> : wait.text}
    </p>
  );
}

function ThinkingAvatar({
  avatar,
  runId,
  seed,
}: {
  readonly avatar: ReceiptAvatar;
  readonly runId: string;
  readonly seed: string | null | undefined;
}) {
  const [open, setOpen] = useState(false);
  const close = useCallback(() => setOpen(false), []);
  useEscapeLayer(open, close, "overlay");
  return (
    <Popover.Root
      open={open}
      onOpenChange={(nextOpen, details) => {
        if (!nextOpen && details.reason === "escape-key") details.event.stopPropagation();
        setOpen(nextOpen);
      }}
    >
      <Popover.Trigger
        openOnHover
        delay={250}
        closeDelay={200}
        data-receipt-avatar={avatar.handle}
        data-receipt-state="thinking"
        aria-label={`${avatar.label}: open its live transcript`}
        title={avatar.label}
        className="relative inline-flex rounded-sm outline-none before:absolute before:-inset-2 before:content-[''] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-solid focus-visible:outline-focus"
      >
        <span className="inline-flex opacity-75 grayscale-60">
          <Avatar handle={avatar.handle} agent size="icon" seed={seed} />
        </span>
        <ThinkingBadge />
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Positioner side="top" align="start" sideOffset={8} collisionPadding={8} className="z-50 outline-none">
          <Popover.Popup
            aria-label={`Live transcript of @${avatar.handle}`}
            className={`${SURFACE} ${POP} flex w-[min(30rem,calc(100vw-1rem))] max-h-[min(36rem,var(--available-height,calc(100dvh-2rem)))] flex-col overflow-hidden`}
          >
            <LazySlot resetKey={`receipt-run:${runId}`} label="transcript" loadingLabel="Loading transcript…" compact>
              <LazyReceiptRunCard handle={avatar.handle} runId={runId} />
            </LazySlot>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}

/** Sits on the avatar's lower right corner, ringed in the page's color so it reads apart from the picture. */
const BADGE =
  "pointer-events-none absolute -right-[5px] -bottom-[3px] flex size-[11px] items-center justify-center rounded-full ring-[1.5px] ring-white dark:ring-ink-900";

/** A check mark: the recipient has the message (received or read). */
function ReadBadge() {
  return (
    <span aria-hidden="true" className={`${BADGE} bg-emerald-600 text-white dark:bg-emerald-500 dark:text-ink-950`}>
      <Icon name="checkTiny" className="size-[7px]" />
    </span>
  );
}

/** A small spinner: a turn given the message is at work. Still, as an open arc, under `prefers-reduced-motion`. */
function ThinkingBadge() {
  return (
    <span aria-hidden="true" data-receipt-spinner="" className={`${BADGE} bg-paper dark:bg-ink-900`}>
      <Icon name="spinner" className="size-[9px] text-working motion-safe:animate-spin" />
    </span>
  );
}
