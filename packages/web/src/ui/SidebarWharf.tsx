import { PlaceLinks } from "@pier/design/kit";

import type { SidebarFooterPlaceItem } from "../sidebar.ts";

/** Workspace tools stay together at the foot of the desktop rail. */
export function SidebarWharf({ places }: { readonly places: readonly SidebarFooterPlaceItem[] }) {
  return (
    <PlaceLinks
      label="Workspace tools"
      vertical
      className="sidebar-wharf mt-auto w-full"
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
