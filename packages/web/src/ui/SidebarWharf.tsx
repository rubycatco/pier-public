import { useLayoutEffect, useState, type RefObject } from "react";

import type { SidebarFooterPlaceItem } from "../sidebar.ts";
import { harborShown } from "../sidebarWidth.ts";
import { PlaceLinks } from "./kit.tsx";

/** Whether the theme draws the harbor in `harbor`, the list's spare space, now. */
function useHarborShown(harbor: RefObject<HTMLElement | null>): boolean {
  const [shown, setShown] = useState(false);
  useLayoutEffect(() => {
    const element = harbor.current;
    if (element === null) return;
    // The row keeps its 36px in the layout either way, so this height does not change when the row switches.
    setShown(harborShown(element.getBoundingClientRect().height));
    const observer = new ResizeObserver(([entry]) => {
      if (entry !== undefined) setShown(harborShown(entry.contentRect.height));
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [harbor]);
  return shown;
}

/**
 * Workspace destinations in a row between the list and the account. While the harbor shows above it, the row sits on
 * the harbor's water (`.sidebar-wharf` in `pixel/theme.css`); otherwise it is a plain row under a rule.
 */
export function SidebarWharf({ harbor, places }: {
  readonly harbor: RefObject<HTMLElement | null>;
  readonly places: readonly SidebarFooterPlaceItem[];
}) {
  const onWater = useHarborShown(harbor);
  return (
    <PlaceLinks
      label="Workspace tools"
      tipOffset={onWater ? 22 : 6}
      className={onWater ? "sidebar-wharf" : "border-t border-ink-200 dark:border-ink-800"}
      links={places.map((place) => ({
        href: place.href,
        label: place.label,
        icon: place.kind,
        current: place.open,
        count:
          place.workingCount === undefined || place.working === undefined
            ? undefined
            : { value: place.workingCount, label: place.working },
      }))}
    />
  );
}
