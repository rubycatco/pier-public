import type { ReactNode } from "react";

import type { CollapsedSectionSummary, SidebarSectionId } from "../sidebar.ts";
import { SIDEBAR_SECTION_TITLES } from "../sidebarOrder.ts";
import { Icon, UnreadBadge, Working } from "./bits.tsx";

export const SECTION_HEADING = "flex min-h-7.5 items-center gap-1.5 px-1 text-[13px] font-semibold text-ink-500 dark:text-ink-400";

export function SectionCount({ count }: { readonly count: number }) {
  return <span className="text-xs font-normal tabular-nums">{count}</span>;
}

/** On phones the count covers only the rows in this section. Active has its own count. */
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
  return (
    <section className="not-first:border-t border-ink-200/70 max-md:pb-1.5 max-md:last-of-type:pb-0 md:border-ink-200 md:pt-1.25 md:first:pt-1.5 md:not-first:mt-1.75 dark:border-ink-800">
      <h2 className="md:sticky md:top-0 md:z-10 md:bg-[#fbf8f9] md:dark:bg-[#201921]">
        <button
          type="button"
          data-sidebar-section={id}
          aria-expanded={!collapsed}
          aria-controls={panelId}
          onClick={() => onToggle(id)}
          className="flex min-h-10 w-full items-center gap-1.75 rounded-md text-left text-sm font-semibold text-ink-600 max-md:aria-[expanded=false]:min-h-12 dark:text-ink-400 transition-colors outline-none select-none hover:bg-ink-200/60 focus-visible:ring-2 focus-visible:ring-signal-500/50 md:focus-visible:ring-inset md:min-h-7.5 md:px-2.25 md:text-ink-700 md:dark:text-ink-200 md:pointer-coarse:min-h-11 dark:hover:bg-ink-800/60"
        >
          <span className="min-w-0 truncate md:text-sm md:font-bold">{SIDEBAR_SECTION_TITLES[id]}</span>
          {count !== undefined && count > 0 && <SectionCount count={count} />}
          {collapsed && summary?.working !== undefined && <Working label={summary.working} />}
          {collapsed && <UnreadBadge unread={summary?.unread} className="md:ml-auto" sidebar />}
          <Icon
            name="chevronDown"
            className={`ml-auto size-4 transition-transform md:order-first md:ml-0 md:w-4.25 md:text-ink-500 md:dark:text-ink-400 duration-150 ${collapsed ? "-rotate-90" : ""}`}
          />
        </button>
      </h2>
      <div id={panelId} hidden={collapsed}>
        {!collapsed && children}
      </div>
    </section>
  );
}
