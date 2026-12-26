import { GROUP_HEADING, GROUP_ROWS, LIST_CHOICE } from "@pier/design/bits";

import { putOffTogether } from "../later.ts";
import { hashForTarget, withMessage } from "../routeHash.ts";
import type { Decision } from "../tasks/boardDecisions.ts";
import { LaterBackSlot } from "./LazyLater.tsx";
import { RefStub } from "./RefStub.tsx";
import { PlaceLink } from "./TaskLink.tsx";

/** Reading one of these decisions leaves it here. Bring back returns the conversation to the queue. */
export function SomedayList({ items }: { readonly items: readonly Decision[] }) {
  if (items.length === 0) return null;
  return (
    <section className="decision-someday min-w-0" aria-labelledby="decision-someday-heading">
      <h3 id="decision-someday-heading" className={GROUP_HEADING}>
        Someday
        <span className="text-[13px] font-medium text-ink-600 tabular-nums dark:text-ink-300">{items.length}</span>
      </h3>
      <ul className={GROUP_ROWS}>
        {items.map(item => {
          const entry = "message" in item ? item.message : undefined;
          const name = entry?.target ?? item.ref ?? item.id;
          const href = entry ? withMessage(hashForTarget(name), entry.message.conv_seq) : hashForTarget(name);
          return (
            <li key={item.id} className="flex items-center gap-1">
              <PlaceLink className={LIST_CHOICE} href={href} title={item.title}>
                <span className="min-w-0">
                  <span className="mb-0.5 flex"><RefStub text={name} cut /></span>
                  <span className="line-clamp-2 text-sm font-medium wrap-anywhere">{item.title}</span>
                  {item.asks && <span className="line-clamp-2 text-xs text-ink-600 wrap-anywhere dark:text-ink-300">{item.asks}</span>}
                </span>
              </PlaceLink>
              <LaterBackSlot name={name} conversationId={item.laterTarget.conversationId} all={putOffTogether(item.laterTarget)?.what} />
            </li>
          );
        })}
      </ul>
    </section>
  );
}
