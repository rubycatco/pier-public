/** The status tabs above the Docs list (`#/docs`), each with the mark its Docs carry in the list. */
import { SEGMENT_GROUP, segmentClass } from "@pier/design/bits";

import type { DocIndexStatusFilter } from "../docs/docsIndex.ts";
import { DocStatusMark } from "./DocsRow.tsx";

export interface DocStatusTab {
  readonly value: DocIndexStatusFilter;
  readonly label: string;
  readonly count: number;
}

/** On a phone the marks give way to the shelf beside the tabs, and only the chosen tab says its count. */
export function DocStatusTabs({
  tabs,
  current,
  onChoose,
}: {
  readonly tabs: readonly DocStatusTab[];
  readonly current: DocIndexStatusFilter;
  onChoose(status: DocIndexStatusFilter): void;
}) {
  return (
    <div role="group" aria-label="Filter Docs by status" className={SEGMENT_GROUP}>
      {tabs.map((tab) => {
        const active = current === tab.value;
        return (
          <button key={tab.value} type="button" aria-pressed={active} onClick={() => onChoose(tab.value)} className={segmentClass(active)}>
            {tab.value !== "active" && <DocStatusMark status={tab.value} className="size-3 max-sm:hidden" />}
            <span>{tab.label}</span>
            <span className={`text-[11px] tabular-nums text-ink-500 dark:text-ink-400 ${active ? "" : "max-sm:hidden"}`}>{tab.count}</span>
          </button>
        );
      })}
    </div>
  );
}
