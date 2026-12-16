import { Popover } from "@base-ui/react/popover";
import { useQuery } from "@tanstack/react-query";
import { useCallback, useMemo, useState } from "react";

import type { MessageDto, ReceiptDto } from "@pier/shared/protocol";

import {
  candidateRuns,
  describeReceiptAvatars,
  formatInlineReceiptTitle,
  receiptAvatars,
  runsThinkingOn,
  type ReceiptAvatar,
} from "../messages/receipts.ts";
import { Avatar, formatTime } from "./bits.tsx";
import { useEscapeLayer } from "./KeyboardShortcuts.tsx";
import { POP, SURFACE } from "./kit.tsx";
import { createLazyComponent, LazySlot } from "./LazySlot.tsx";
import { useActors, useDisplayTimeZone, useRuns, useSession } from "./session.ts";

// The live transcript loads only when a thinking avatar is opened.
const LazyReceiptRunCard = createLazyComponent(async () => (await import("./ReceiptRunCard.tsx")).ReceiptRunCard);

/**
 * Small avatars under the signed-in person's latest message with recipients (T-929): dimmed until received, still
 * once received or read, and a pulsing ring while a turn that was given this message is at work. Hovering or
 * tapping a thinking avatar opens that Run's live transcript. Only the owner, who may read traces and transcripts,
 * ever sees `thinking`; the trace is read only while a recipient has a Run at work in the conversation.
 */
export function ReceiptAvatars({
  message,
  receipts,
}: {
  readonly message: Pick<MessageDto, "id" | "conversation_id">;
  readonly receipts: readonly ReceiptDto[];
}) {
  const { api, me } = useSession();
  const owner = me.kind === "human" && me.role === "owner";
  const runs = useRuns().data?.runs;
  const candidates = useMemo(
    () => (owner && runs !== undefined ? candidateRuns(receipts, runs, message.conversation_id) : []),
    [owner, runs, receipts, message.conversation_id],
  );
  // Refreshed on `trace:new` with the other `debug` queries, only while enabled.
  const trace = useQuery({
    queryKey: ["debug", "message", message.id],
    queryFn: () => api.messageTrace(message.id),
    enabled: candidates.length > 0,
  });
  const avatars = useMemo(
    () => receiptAvatars(receipts, runsThinkingOn(candidates.length > 0 ? trace.data : undefined, candidates)),
    [receipts, candidates, trace.data],
  );
  const { effective: displayTimeZone } = useDisplayTimeZone();
  const title = useMemo(
    () => formatInlineReceiptTitle(receipts, (iso) => formatTime(iso, undefined, displayTimeZone)),
    [receipts, displayTimeZone],
  );
  const seeds = useActors().data?.actors;
  const seedOf = (actorId: string) => seeds?.find((actor) => actor.id === actorId)?.avatar_seed;

  return (
    <span
      data-message-receipts="inline"
      role="group"
      aria-label={describeReceiptAvatars(avatars)}
      title={title}
      className="inline-flex min-w-0 flex-wrap items-center gap-1"
    >
      {avatars.map((avatar) =>
        avatar.state === "thinking" && avatar.runId !== undefined ? (
          <ThinkingAvatar key={avatar.actorId} avatar={avatar} runId={avatar.runId} seed={seedOf(avatar.actorId)} />
        ) : (
          <span
            key={avatar.actorId}
            data-receipt-avatar={avatar.handle}
            data-receipt-state={avatar.state}
            title={avatar.label}
            className={`inline-flex ${avatar.state === "pending" ? "opacity-35 grayscale" : ""}`}
          >
            <Avatar handle={avatar.handle} agent={avatar.kind === "agent"} size="icon" seed={seedOf(avatar.actorId)} />
          </span>
        ),
      )}
    </span>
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
        className="relative inline-flex rounded-sm outline-none before:absolute before:-inset-2 before:content-[''] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-solid focus-visible:outline-signal-500"
      >
        <Avatar handle={avatar.handle} agent size="icon" seed={seed} />
        {/* Pulses; still, in the same ring, under `prefers-reduced-motion`. */}
        <span
          aria-hidden="true"
          className="pointer-events-none absolute -inset-[3px] rounded-[5px] ring-2 ring-working motion-safe:animate-pulse"
        />
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Positioner side="top" align="start" sideOffset={8} collisionPadding={8} className="z-50 outline-none">
          <Popover.Popup
            aria-label={`Live transcript of @${avatar.handle}`}
            className={`${SURFACE} ${POP} flex w-[min(26rem,calc(100vw-1rem))] max-h-[min(30rem,var(--available-height,calc(100dvh-2rem)))] flex-col overflow-hidden`}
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
