import { useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";

import type { SidebarSection } from "@pier/shared/protocol";
import { reportFailure } from "@pier/design/kit";

import { isArchived } from "../agents/archived.ts";
import { answered } from "../kept/kept.ts";
import { buildPinnedSidebarEntries, channelBareName, splitSidebarChannels, type ChannelPinTarget } from "../sidebar.ts";
import {
  createSidebarOrderController,
  describeMove,
  inSidebarOrder,
  SIDEBAR_SECTION_TITLES,
  type SidebarOrderController,
  type SidebarOrderRow,
  type SidebarPlace,
} from "../sidebarOrder.ts";
import { announce } from "./announce.ts";
import { messageOf, useActors, useChannelPins, useChannels, useDmPins, useDocPins, useSession } from "./session.ts";
import { useSortableList, type SortableList } from "./useSortableList.ts";

/** A row of a section as it is drawn and moved: `key` as React keys it, `id` and `target` as the order names it. */
export interface SortRow extends SidebarOrderRow {
  readonly key: string;
  /** How a screen reader names it after a move, such as `#dev`, `D-12 Plan` or `@scout`. */
  readonly label: string;
  /** What it is and what it is called, for a row drawn only to be moved (phones). */
  readonly kind: "channel" | "private" | "doc" | "dm";
  readonly name: string;
}

/** Each row's place as this page has just set it, over the place the server last said. */
function withPlaces<T extends { readonly sidebar_position?: SidebarPlace }>(
  rows: readonly T[],
  places: ReadonlyMap<string, number>,
  idOf: (row: T) => string,
): readonly T[] {
  if (places.size === 0) return rows;
  return rows.map((row) => {
    const place = places.get(idOf(row));
    return place === undefined ? row : { ...row, sidebar_position: place };
  });
}

export type SidebarSections = ReturnType<typeof useSidebarSections>;

/** Orders sent from this page: shown at once, then the server's lists fetched again (`sidebarOrder.ts`). */
function useSidebarOrderController(): SidebarOrderController {
  const { api, refreshAfterMutation } = useSession();
  const apiRef = useRef(api);
  apiRef.current = api;
  const refreshRef = useRef(refreshAfterMutation);
  refreshRef.current = refreshAfterMutation;
  const [controller] = useState(() =>
    createSidebarOrderController({
      send: (section, targets) => apiRef.current.setSidebarOrder({ section, targets }),
      refresh: async (section) => {
        const lists = section === "channels" ? [["channels"]] : section === "dms" ? [["actors"]] : [["channels"], ["docs", "list"], ["actors"]];
        await refreshRef.current(...lists.map((queryKey) => ({ queryKey })));
      },
      onFailed: (section, error) =>
        reportFailure(`Could not keep the new order of ${SIDEBAR_SECTION_TITLES[section]}`, messageOf(error)),
    }),
  );
  return controller;
}

/**
 * The sidebar's Pinned, Channels and Direct messages sections, each in the owner's order (placed rows by place, the
 * rest in the section's default order), with the rows each section is reordered by and whether all of its lists are
 * in yet: a section is only reordered whole, never from a list still loading.
 */
export function useSidebarSections() {
  const { effectiveChannels: pinnedChannels, pinnedIds, isPinned, togglePin: pinChannel } = useChannelPins();
  const { effectiveDocs: pinnedDocs, pinnedDocRefSet, loaded: docsIn } = useDocPins();
  const { effectiveOthers: everyOther, pinnedActorIds, isDmPinned, togglePin: pinDm } = useDmPins();
  const order = useSidebarOrderController();
  const places = useSyncExternalStore(order.subscribe, order.getSnapshot);
  // Not from what the browser kept: a place given there would be counted from rows that may have moved.
  const channelsIn = answered(useChannels()) !== undefined;
  const actorsIn = answered(useActors()) !== undefined;

  const effectiveChannels = useMemo(() => withPlaces(pinnedChannels, places, (channel) => channel.id), [pinnedChannels, places]);
  const effectiveDocs = useMemo(() => withPlaces(pinnedDocs, places, (doc) => doc.conversation_id), [pinnedDocs, places]);
  // An archived agent's direct message is left out, pinned or not; its pin, and links to it, stay.
  const effectiveOthers = useMemo(
    () => withPlaces(everyOther.filter((actor) => !isArchived(actor)), places, (actor) => actor.id),
    [everyOther, places],
  );
  const pinnedEntries = useMemo(
    () => pinnedInSidebarOrder(buildPinnedSidebarEntries(effectiveChannels, effectiveDocs, effectiveOthers)),
    [effectiveChannels, effectiveDocs, effectiveOthers],
  );
  const unpinnedChannels = useMemo(
    () => inSidebarOrder(splitSidebarChannels(effectiveChannels, pinnedIds).unpinned),
    [effectiveChannels, pinnedIds],
  );
  const unpinnedOthers = useMemo(
    () => inSidebarOrder(splitSidebarChannels(effectiveOthers, pinnedActorIds).unpinned),
    [effectiveOthers, pinnedActorIds],
  );
  const rows = useMemo(() => {
    const channelRow = (channel: (typeof unpinnedChannels)[number], key = channel.id): SortRow => ({
      key,
      id: channel.id,
      target: channel.id,
      label: channel.target,
      kind: channel.kind === "private" ? "private" : "channel",
      name: channelBareName(channel),
    });
    const dmRow = (actor: (typeof unpinnedOthers)[number], key = actor.id): SortRow => ({
      key,
      id: actor.id,
      target: `@${actor.handle}`,
      label: `@${actor.handle}`,
      kind: "dm",
      name: actor.handle,
    });
    return {
      pinned: pinnedEntries.map((entry): SortRow =>
        entry.kind === "channel"
          ? channelRow(entry.channel, entry.key)
          : entry.kind === "doc"
            ? {
                key: entry.key,
                id: entry.doc.conversation_id,
                target: entry.doc.conversation_id,
                label: `${entry.doc.ref} ${entry.doc.title}`,
                kind: "doc",
                name: entry.doc.title,
              }
            : dmRow(entry.actor, entry.key),
      ),
      channels: unpinnedChannels.map((channel) => channelRow(channel)),
      dms: unpinnedOthers.map((actor) => dmRow(actor)),
    };
  }, [pinnedEntries, unpinnedChannels, unpinnedOthers]);

  return {
    effectiveChannels,
    effectiveOthers,
    pinnedDocRefSet,
    isPinned,
    isDmPinned,
    togglePin: (row: ChannelPinTarget, next?: boolean) => (row.kind === "dm" ? pinDm : pinChannel)(row, next),
    pinnedEntries,
    unpinnedChannels,
    unpinnedOthers,
    rows,
    ready: { pinned: channelsIn && docsIn && actorsIn, channels: channelsIn, dms: actorsIn } as Readonly<Record<SidebarSection, boolean>>,
    reorder: order.reorder,
  };
}

type Placed = { readonly sidebar_position?: SidebarPlace };
type PinnedRow =
  | { readonly kind: "channel"; readonly channel: Placed }
  | { readonly kind: "doc"; readonly doc: Placed }
  | { readonly kind: "dm"; readonly actor: Placed };

const placeOfPinned = (entry: PinnedRow): SidebarPlace =>
  entry.kind === "channel" ? entry.channel.sidebar_position : entry.kind === "doc" ? entry.doc.sidebar_position : entry.actor.sidebar_position;

/** Pinned rows in the owner's order: placed ones by place, the rest in the order they were pinned. */
function pinnedInSidebarOrder<E extends PinnedRow>(entries: readonly E[]): readonly E[] {
  const placed = entries.map((entry) => ({ entry, sidebar_position: placeOfPinned(entry) }));
  const ordered = inSidebarOrder(placed);
  return ordered === placed ? entries : ordered.map((row) => row.entry);
}

/**
 * A sidebar section's `<ul>` whose rows can be dragged into a new order (desktop: the row; phones: its handle) or
 * moved with ⌘⇧↑ / ⌘⇧↓ (Ctrl+Shift+↑ / ↓ elsewhere). Each new order is sent at once and announced to a screen reader.
 */
export function SortableRows({
  section,
  rows,
  enabled,
  grab,
  reorder,
  className = "",
  children,
}: {
  readonly section: SidebarSection;
  readonly rows: readonly SortRow[];
  readonly enabled: boolean;
  readonly grab: "row" | "handle";
  reorder(section: SidebarSection, rows: readonly SidebarOrderRow[]): void;
  readonly className?: string;
  children(sortable: SortableList): ReactNode;
}) {
  const keys = useMemo(() => rows.map((row) => row.key), [rows]);
  const byKey = useMemo(() => new Map(rows.map((row) => [row.key, row])), [rows]);
  const sortable = useSortableList({
    keys,
    enabled,
    grab,
    onMove: (next, moved) => {
      reorder(
        section,
        next.flatMap((key) => {
          const row = byKey.get(key);
          return row === undefined ? [] : [{ id: row.id, target: row.target }];
        }),
      );
      const row = byKey.get(moved);
      if (row !== undefined) announce(describeMove(row.label, next.indexOf(moved), next.length, section));
    },
  });
  return (
    <ul ref={sortable.listRef} data-sortable-section={section} className={`relative ${className}`}>
      {children(sortable)}
      <li
        ref={sortable.indicatorRef}
        aria-hidden="true"
        hidden
        className="pointer-events-none absolute inset-x-1 z-20 h-0.5 bg-ink-900 dark:bg-ink-50"
      />
    </ul>
  );
}

/** Classes for a row that can be dragged: lifted while it moves, and not selectable as text. */
export const SORTABLE_ROW =
  "select-none data-dragging:z-10 data-dragging:bg-paper data-dragging:shadow-sheet-sm data-dragging:ring-2 data-dragging:ring-line";
