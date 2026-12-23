import type { ReactNode } from "react";

import type { CollapsedSectionSummary, SidebarSectionId } from "../sidebar.ts";
import { SIDEBAR_SECTION_TITLES } from "../sidebarOrder.ts";
import { Icon, navRowClass, UnreadBadge, Working } from "./bits.tsx";

export const SECTION_HEADING = "flex min-h-7.5 items-center gap-1.5 px-1 text-[13px] font-semibold text-ink-500 dark:text-ink-400";

function SectionCount({ count }: { readonly count: number }) {
  return <span className="text-xs font-normal tabular-nums">{count}</span>;
}

/** On phones the count covers only the rows in this section. Active conversations appear separately above the collapsible sections. */
export function SidebarSection({
  id,
  count,
  collapsed,
  summary,
  onToggle,
  children,
}: {
  readonly id: SidebarSectionId;
  readonly count?: number;
  readonly collapsed: boolean;
  readonly summary?: CollapsedSectionSummary;
  onToggle(section: SidebarSectionId): void;
  readonly children: ReactNode;
}) {
  const panelId = `sidebar-section-${id}`;
  // Keep the phone's negative margins in its padded list, even during a viewport change.
  const sectionClass = summary !== undefined
    ? "mx-2.5 flex-none not-first:mt-3 @max-[11.25rem]:mx-1.5"
    : id === "pinned"
      ? "not-first:mt-1.5 pb-1.5"
      : "-mx-1.5 not-first:mt-1 rounded-lg bg-ink-100/70 px-1.5 dark:bg-ink-200/10";
  return (
    <section className={sectionClass}>
      <h2 className="md:sticky md:top-0 md:z-10 md:bg-sidebar">
        <button
          type="button"
          data-sidebar-section={id}
          title={collapsed && summary ? SIDEBAR_SECTION_TITLES[id] : undefined}
          aria-expanded={!collapsed}
          aria-controls={panelId}
          onClick={() => onToggle(id)}
          className={`${navRowClass("heading")} w-full`}
        >
          <span className="flex min-w-0 items-center gap-1.75 md:flex-1">
            <span className="truncate">{SIDEBAR_SECTION_TITLES[id]}</span>
            {count !== undefined && count > 0 && <SectionCount count={count} />}
          </span>
          {collapsed && summary?.working !== undefined && <Working label={summary.working} />}
          {collapsed && <UnreadBadge unread={summary?.unread} sidebar />}
          <Icon
            name="chevronDown"
            className={`size-4 transition-transform duration-150 max-md:ml-auto md:order-first md:mx-0.5 md:size-3 ${collapsed ? "-rotate-90" : ""}`}
          />
        </button>
      </h2>
      <div id={panelId} hidden={collapsed}>
        {!collapsed && children}
      </div>
    </section>
  );
}
