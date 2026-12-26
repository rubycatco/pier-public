import type { ReactNode } from "react";

import { Icon, navRowClass, UnreadBadge, Working } from "@pier/design/bits";

import type { CollapsedSectionSummary, SidebarSectionId } from "../sidebar.ts";
import { SIDEBAR_SECTION_TITLES } from "../sidebarOrder.ts";

export const SECTION_HEADING = "flex min-h-7.5 items-center gap-1.5 px-1 title-type text-[13px] text-ink-500 dark:text-ink-400";

function SectionCount({ count }: { readonly count: number }) {
  return <span className="font-sans text-xs font-normal tracking-normal tabular-nums">{count}</span>;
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
  const sectionClass = summary !== undefined
    ? "mx-2.5 flex-none not-first:mt-3 @max-[11.25rem]:mx-1.5"
    : id === "pinned"
      ? "not-first:mt-1.5 pb-1.5"
      : "not-first:mt-1.5";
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
