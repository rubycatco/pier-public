import { useId, useState } from "react";

import type { ConversationDto, QueuedWakeDto } from "@pier/shared/protocol";

import { runtimeName } from "../agents/agentDetails.ts";
import { hashForConversation } from "../routes.ts";
import { slotWaitLead, type OfflineMachine, type RunsQueuedItemView, type WakeSlotHolder } from "../runs/runsView.ts";
import { CHIP, formatTime, Icon, LINK, QUIET_BUTTON, RuntimeIcon, TONE } from "./bits.tsx";
import { BusyWaitNote } from "./BusyWaitNote.tsx";
import { PlaceLink } from "./TaskLink.tsx";
import { Who } from "./Who.tsx";

export function TargetWhere({
  conversation,
  taskTitle,
}: {
  readonly conversation: ConversationDto | null;
  readonly taskTitle: string | null;
}) {
  if (conversation === null) {
    return <span className="text-ink-500 dark:text-ink-400">in a conversation you cannot see</span>;
  }
  return (
    <span className="min-w-0 break-words">
      {"in "}
      <PlaceLink className={LINK} href={hashForConversation(conversation)}>
        {conversation.target}
      </PlaceLink>
      {taskTitle !== null && (
        <span className="text-ink-600 dark:text-ink-300">
          {" · "}
          {taskTitle}
        </span>
      )}
    </span>
  );
}

function SlotWaitNote({
  wake,
  holders,
}: {
  readonly wake: Pick<QueuedWakeDto, "reason" | "runner_name">;
  readonly holders: readonly WakeSlotHolder[];
}) {
  return (
    <>
      {slotWaitLead(wake)}
      {holders.length > 0 && (
        <>
          {" (at work: "}
          {holders.map((holder, index) => (
            <span key={`${holder.agentHandle}-${holder.conversation?.id ?? index}`}>
              {index > 0 && ", "}
              <Who handle={holder.agentHandle} /> in{" "}
              {holder.conversation === null ? (
                "a conversation you cannot see"
              ) : (
                <PlaceLink className={LINK} href={hashForConversation(holder.conversation)}>
                  {holder.conversation.target}
                </PlaceLink>
              )}
            </span>
          ))}
          {")"}
        </>
      )}
    </>
  );
}

/** Something that needs an agent and has no Run yet: why, and for how long. */
export function QueuedRow({ item, grouped = false }: { readonly item: RunsQueuedItemView; readonly grouped?: boolean }) {
  const { wake } = item;
  const rowAccent = item.hardBlocked && !grouped ? "bg-amber-50/25 dark:bg-amber-950/10" : "";

  return (
    <li className={`px-3.5 py-2.5 ${rowAccent}`}>
      <div className="flex items-baseline justify-between gap-2 text-sm">
        <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 break-words">
          {wake.runtime !== null && (
            <RuntimeIcon runtime={wake.runtime} className="size-3.5" title={runtimeName(wake.runtime)} />
          )}
          <Who handle={wake.agent_handle} className="font-semibold text-ink-900 dark:text-ink-100" />
          {!grouped && <span className={`${CHIP} ${TONE[item.chipTone]}`}>{item.chipLabel}</span>}
          <TargetWhere conversation={wake.conversation} taskTitle={item.taskTitle} />
        </div>
        <span
          className="shrink-0 text-xs text-ink-500 tabular-nums dark:text-ink-400"
          title={`Since ${formatTime(wake.since)}`}
        >
          waiting {item.waitingFor}
        </span>
      </div>

      {!grouped && (
        <p className="mt-1.5 text-[13px] leading-5 break-words text-ink-700 dark:text-ink-200">
          {wake.reason === "busy" ? (
            <BusyWaitNote target={item.busyTarget} />
          ) : wake.reason === "no_slot" || wake.reason === "no_task_slot" ? (
            <SlotWaitNote wake={wake} holders={item.holders} />
          ) : (
            item.reasonText
          )}
        </p>
      )}
    </li>
  );
}

/** One wait is already as short as its summary. Mount the disclosure only while there is a group. */
export function OfflineRow({ machine }: { readonly machine: OfflineMachine }) {
  if (machine.items.length === 1) return <QueuedRow item={machine.items[0]!} />;
  return <OfflineGroup machine={machine} />;
}

function OfflineGroup({ machine }: { readonly machine: OfflineMachine }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <li className="bg-amber-50/25 dark:bg-amber-950/10">
      <div className="p-1.5">
        <button
          type="button"
          className={`${QUIET_BUTTON} w-full`}
          aria-expanded={open}
          aria-controls={id}
          onClick={() => setOpen((wasOpen) => !wasOpen)}
        >
          <Icon name="chevronDown" className={`size-4 shrink-0 transition-transform ${open ? "" : "-rotate-90"}`} />
          <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1">
            <span className="min-w-0 wrap-anywhere">{machine.name}</span>
            <span className={`${CHIP} ${TONE.amber}`}>Offline</span>
            <span>{machine.items.length} wakes waiting</span>
          </span>
        </button>
      </div>
      <ul id={id} hidden={!open} className="divide-y divide-ink-200/75 dark:divide-ink-800">
        {open && machine.items.map((item) => <QueuedRow key={item.key} item={item} grouped />)}
      </ul>
    </li>
  );
}
