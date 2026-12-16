/**
 * The badge in a direct conversation's, a thread's or a Task's header: what the agents' Runs started for it spent
 * (T-586). Hidden while none has run. One click opens the details, loaded only then.
 */

import { useQuery } from "@tanstack/react-query";
import { useRef, useState, type ReactNode, type RefObject } from "react";

import { badgeLabel, badgeParts, conversationUsageKey } from "../usage/conversationUsage.ts";
import { Icon } from "./bits.tsx";
import { ModalDialog, Tip, type MenuAction } from "./kit.tsx";
import { createLazyComponent, LazySlot } from "./LazySlot.tsx";
import { useSession } from "./session.ts";

const LazyConversationUsageDetails = createLazyComponent(async () => (await import("./ConversationUsageDetails.tsx")).ConversationUsageDetails);

/** What the agents' Runs for a conversation spent; undefined while unknown or while none has run. */
function useUsageSummary(conversationId: string | undefined, enabled = true) {
  const { api } = useSession();
  const summary = useQuery({
    queryKey: [...conversationUsageKey(conversationId ?? ""), "summary"],
    queryFn: () => api.conversationUsageSummary(conversationId ?? ""),
    enabled: enabled && conversationId !== undefined,
  });
  const total = summary.data?.conversation_id === conversationId ? summary.data?.total : undefined;
  const text = total === undefined ? null : badgeParts(total);
  return total === undefined || text === null ? undefined : { total, text };
}

function UsageDialog({ conversationId, open, onClose, openerRef }: {
  readonly conversationId: string;
  readonly open: boolean;
  onClose(): void;
  readonly openerRef: RefObject<HTMLElement | null>;
}) {
  return (
    <ModalDialog
      open={open}
      onClose={onClose}
      finalFocus={() => (openerRef.current?.isConnected === true ? openerRef.current : true)}
      size="wide"
      title="Agents' usage here"
      subtitle="Every Run started for this conversation, by any agent."
    >
      {open && (
        <LazySlot resetKey={`conversation-usage:${conversationId}`} label="usage details" loadingLabel="Loading usage…" compact>
          <LazyConversationUsageDetails conversationId={conversationId} />
        </LazySlot>
      )}
    </ModalDialog>
  );
}

/** Read again with the Runs: a change of them refreshes `conversation-usage` (`messages/timelineStore.ts`). */
export function ConversationUsageBadge({ conversationId, className = "" }: { readonly conversationId: string | undefined; readonly className?: string }) {
  const [open, setOpen] = useState(false);
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const usage = useUsageSummary(conversationId);
  if (conversationId === undefined || usage === undefined) return null;
  const label = badgeLabel(usage.total);
  return (
    <>
      <Tip label={label}>
        <button
          ref={buttonRef}
          type="button"
          data-conversation-usage={conversationId}
          aria-haspopup="dialog"
          aria-label={label}
          onClick={() => setOpen(true)}
          className={`inline-flex shrink-0 items-center gap-1 rounded-md border border-ink-200 bg-white px-1.5 py-0.5 text-xs font-medium text-ink-600 tabular-nums transition-colors pointer-coarse:min-h-8 hover:border-ink-300 hover:bg-ink-100 dark:border-ink-700 dark:bg-ink-800 dark:text-ink-300 dark:hover:border-ink-500 ${className}`}
        >
          <Icon name="runs" className="size-3.5" />
          <span className="whitespace-nowrap">
            {usage.text.spent}
            <span className="max-sm:hidden"> · {usage.text.runs}</span>
          </span>
        </button>
      </Tip>
      <UsageDialog conversationId={conversationId} open={open} onClose={() => setOpen(false)} openerRef={buttonRef} />
    </>
  );
}

const NO_OPENER: RefObject<HTMLElement | null> = { current: null };

/**
 * The badge as an item of a phone header's "More" menu (T-853), with the dialog it opens: render `dialog` whether or
 * not the menu is open. No item while `enabled` is false or nothing has run.
 */
export function useConversationUsageAction(
  conversationId: string | undefined,
  enabled: boolean,
): { readonly action: MenuAction | undefined; readonly dialog: ReactNode } {
  const [open, setOpen] = useState(false);
  const usage = useUsageSummary(conversationId, enabled);
  if (!enabled || conversationId === undefined || usage === undefined) return { action: undefined, dialog: null };
  return {
    action: { label: `Usage: ${usage.text.spent} · ${usage.text.runs}`, handsOffFocus: true, onSelect: () => setOpen(true) },
    dialog: <UsageDialog conversationId={conversationId} open={open} onClose={() => setOpen(false)} openerRef={NO_OPENER} />,
  };
}
