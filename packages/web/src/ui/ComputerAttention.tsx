import { Icon, CHIP, TONE } from "@pier/design/bits";

import type { ComputerAttention } from "../manage/computerSummary.ts";
import type { summarizeComputerSlotGroups } from "../manage/manageView.ts";
import { limitNote } from "../agents/agentDetails.ts";
import { RuntimeIcon } from "./RuntimeIcon.tsx";
import { formatTime } from "../time.ts";

export function Warning() {
  return <Icon name="warning" className="size-3.5" />;
}

/**
 * What on a computer needs the owner's hand, as one row of chips: the same in the list and in its details, so the
 * cards can keep their readings quiet. Nothing when all is well.
 */
export function AttentionChips({
  name,
  items,
  slots,
  className,
}: {
  readonly name: string;
  readonly items: readonly ComputerAttention[];
  readonly slots: Pick<ReturnType<typeof summarizeComputerSlotGroups>, "overCap" | "limits">;
  readonly className: string;
}) {
  if (items.length === 0 && !slots.overCap && slots.limits.length === 0) return null;
  return (
    <ul className={className} aria-label={`Needs attention on ${name}`}>
      {items.map((item) => (
        <li key={item.key} className={`${CHIP} gap-1 ${TONE[item.tone]}`} title={item.title}>
          {item.tone === "neutral" ? <Icon name="send" className="size-3" /> : <Warning />}
          {item.text}
        </li>
      ))}
      {slots.overCap && <li className={`${CHIP} ${TONE.amber}`}>Over lowered cap</li>}
      {slots.limits.map(({ runtime, runtimeLabel, limit, account }) => (
        <li key={`${runtime ?? "__none__"}/${account ?? ""}`} className={`${CHIP} gap-1 ${TONE.amber}`} title={limitNote(limit, (iso) => formatTime(iso))}>
          <RuntimeIcon runtime={limit.runtime} className="size-3.5" />
          <span>
            {runtimeLabel}{account === undefined ? "" : ` (${account})`} {limit.failure === "rate_limited" ? "rate limited" : "usage limit"} until {formatTime(limit.until)}
          </span>
        </li>
      ))}
    </ul>
  );
}
