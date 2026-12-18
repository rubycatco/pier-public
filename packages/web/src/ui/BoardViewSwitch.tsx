import { CalendarDays } from "lucide-react";
import { BOARD_HASH, TODAY_HASH } from "../routes.ts";
import { PAGE_TITLE, QUIET_BUTTON, SEGMENT_GROUP, segmentClass } from "./bits.tsx";

const VIEWS = [
  { id: "board", label: "Board", href: BOARD_HASH },
  { id: "today", label: "Today", href: TODAY_HASH },
] as const;

/**
 * The current view is the heading and the other view is a link. On the Board, the page's title and the Today link
 * leave the segmented look to the Board's own views (Overview and Decisions, All and For me on the phone), so a
 * change of page does not look like a change of view (T-1170). The waiting count determines how much room Today has.
 */
export function BoardViewSwitch({ current, phone }: { readonly current: (typeof VIEWS)[number]["id"]; readonly phone?: boolean }) {
  if (current === "board") {
    return (
      <nav aria-label="Board or Today" className={`flex items-center gap-1 ${phone ? "@container/title flex-1" : "mr-2 shrink-0"}`}>
        <h1 className={PAGE_TITLE}>Board</h1>
        <a href={TODAY_HASH} className={`${QUIET_BUTTON} relative @max-[6.75rem]/title:px-0 after:absolute after:inset-x-0 after:-inset-y-2`}>
          <CalendarDays aria-hidden="true" className={phone ? "hidden size-3.5 @min-[8rem]/title:inline" : "size-3.5"} />
          Today
        </a>
      </nav>
    );
  }
  return (
    <nav
      aria-label="Board or Today"
      className={`${SEGMENT_GROUP} shrink-0 max-[360px]:*:px-1`}
    >
      {VIEWS.map((view) =>
        view.id === current ? (
          <h1
            key={view.id}
            className={segmentClass(true)}
          >
            {view.label}
          </h1>
        ) : (
          <a
            key={view.id}
            href={view.href}
            className={segmentClass(false)}
          >
            {view.label}
          </a>
        ),
      )}
    </nav>
  );
}
