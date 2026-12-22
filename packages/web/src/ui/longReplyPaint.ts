/**
 * iOS WebKit cuts a layer into tiles once it is taller than 1,280 CSS px times the page's zoom, or 1,024 px
 * when the phone runs low on memory, and paints such a layer of its own only around what is in view (T-1211).
 */
const MAX_WHOLE_LAYER_HEIGHT = 1024;

/**
 * A message can fit on screen and still scroll past the list's painted area (713 px in a 735 px
 * viewport in T-1488). On tall phones, protect rows over half a whole layer as well. Short rows
 * and clamped previews can still share the list's backing store.
 */
export function rowPaint(rowHeight: number, boxHeight: number, zoom: number): "list" | "whole" | "parts" {
  if (boxHeight <= 0 || rowHeight <= Math.min(boxHeight, MAX_WHOLE_LAYER_HEIGHT / 2)) return "list";
  return rowHeight * zoom <= MAX_WHOLE_LAYER_HEIGHT ? "whole" : "parts";
}

/**
 * The parts of a reply too tall for one layer that get layers instead: the largest that are no taller than `max`.
 * A part too tall gives way to its own parts; a block too tall with none stays with the list.
 */
export function paintCover<T>(parts: readonly T[], height: (part: T) => number, inner: (part: T) => readonly T[], max: number): T[] {
  const cover: T[] = [];
  const visit = (part: T): void => {
    if (height(part) <= max) cover.push(part);
    else for (const smaller of inner(part)) visit(smaller);
  };
  for (const part of parts) visit(part);
  return cover;
}

const elements = (parent: Element): HTMLElement[] =>
  [...parent.children].filter((child): child is HTMLElement => child instanceof HTMLElement);

/** What a part too tall is made of: a paint group's blocks, or a list's items and the groups `paintGroups` put them in. */
const smallerParts = (part: HTMLElement): HTMLElement[] =>
  part.hasAttribute("data-paint-group") || part.tagName === "UL" || part.tagName === "OL" ? elements(part) : [];

/** How far at most a part's layer reaches into its neighbor, so WebKit paints it before it scrolls into view. */
const MAX_REACH = 240;
/** Parts this close are neighbors: nothing but the space between blocks lies between them. */
const NEIGHBOR_GAP = 16;

interface Span {
  readonly top: number;
  readonly bottom: number;
}

/**
 * How far each part's layer reaches past it, in CSS px: down into the next part, or for the last part up into the one
 * before. WebKit drops what a layer painted once it is out of view, so a layer that ends just above the screen would be
 * blank when the reader scrolls back up to it; reaching into the part on screen keeps it painted (T-1211).
 * The reach stays within the neighbor, which has a layer of its own, and keeps the layer no taller than `max`, less
 * 2 px for rounding.
 */
export function layerReaches(parts: readonly Span[], max: number): number[] {
  return parts.map((part, index) => {
    const last = index === parts.length - 1;
    const neighbor = parts[last ? index - 1 : index + 1];
    if (neighbor === undefined) return 0;
    const gap = last ? part.top - neighbor.bottom : neighbor.top - part.bottom;
    if (gap < 0 || gap > NEIGHBOR_GAP) return 0;
    const room = Math.floor(max - (part.bottom - part.top)) - 2;
    const reach = Math.max(0, Math.min(MAX_REACH, room, Math.floor(neighbor.bottom - neighbor.top)));
    return last ? -reach : reach;
  });
}

function unlayer(part: HTMLElement): void {
  part.style.willChange = "";
  part.style.boxShadow = "";
}

/** The blocks of a reply's text, and the wrappers `paintGroups` put them in, that WebKit can paint whole. */
function replyParts(row: HTMLElement, max: number): HTMLElement[] {
  const body = row.querySelector(".message-prose > .markdown");
  return body === null ? [] : paintCover(elements(body), (part) => part.offsetHeight, smallerParts, max);
}

/**
 * On a phone WebKit can scroll past the painted tiles of the message list before it
 * paints the next ones, cutting through a line halfway up a long reply (T-1131).
 * Ask WebKit to paint a long visible message as one layer when possible.
 * The opacity hint leaves the offset parent and message positions intact.
 * A reply too tall for one whole layer gets layers on the few groups of its blocks that are short enough instead:
 * as one layer it would be painted only around what is in view, and show the page through the rest (T-1211).
 */
export function keepLongRepliesPainted(scroller: HTMLElement, list: HTMLElement): () => void {
  const visible = new Set<HTMLElement>();
  const layered = new Map<HTMLElement, readonly HTMLElement[]>();
  const zoomed = scroller.ownerDocument.defaultView?.visualViewport ?? null;
  const layerParts = (row: HTMLElement, parts: readonly HTMLElement[], max: number): void => {
    for (const part of layered.get(row) ?? []) if (!parts.includes(part)) unlayer(part);
    const reaches = layerReaches(parts.map((part) => part.getBoundingClientRect()), max);
    parts.forEach((part, index) => {
      const reach = reaches[index] ?? 0;
      part.style.willChange = "opacity";
      // A transparent shadow paints nothing and moves nothing, but WebKit sizes the layer to hold it.
      part.style.boxShadow = reach === 0 ? "" : `0 ${reach}px transparent`;
    });
    if (parts.length > 0) layered.set(row, parts);
    else layered.delete(row);
  };
  const update = (): void => {
    const height = scroller.clientHeight;
    const zoom = zoomed?.scale ?? 1;
    for (const row of visible) {
      const paint = rowPaint(row.offsetHeight, height, zoom);
      row.style.willChange = paint === "whole" ? "opacity" : "";
      const max = MAX_WHOLE_LAYER_HEIGHT / zoom;
      layerParts(row, paint === "parts" ? replyParts(row, max) : [], max);
    }
  };
  const sizes = new ResizeObserver(update);
  sizes.observe(scroller);
  // Pinching changes the page's zoom, which WebKit counts in the layer's size.
  zoomed?.addEventListener("resize", update);

  const release = (row: HTMLElement) => {
    if (!visible.delete(row)) return;
    sizes.unobserve(row);
    row.style.willChange = "";
    layerParts(row, [], 0);
  };
  // Leave offscreen rows in the list so WebKit can paint them ahead of the scroll position.
  const visibility = new IntersectionObserver((entries) => {
    for (const { target, isIntersecting } of entries) {
      if (!(target instanceof HTMLElement)) continue;
      if (isIntersecting && target.parentElement === list) {
        visible.add(target);
        sizes.observe(target);
      } else release(target);
    }
  }, { root: scroller });

  // Keep the visible reply's layer through appends and prepends, even while WebKit is scrolling.
  const watch = (node: Node) => {
    if (node instanceof HTMLElement && node.hasAttribute("data-conv-seq")) visibility.observe(node);
  };
  for (const row of list.children) watch(row);
  const changes = new MutationObserver((records) => {
    for (const { removedNodes, addedNodes } of records) {
      for (const row of removedNodes) {
        if (!(row instanceof HTMLElement)) continue;
        visibility.unobserve(row);
        release(row);
      }
      for (const row of addedNodes) watch(row);
    }
  });
  changes.observe(list, { childList: true });
  return () => {
    changes.disconnect();
    visibility.takeRecords();
    visibility.disconnect();
    sizes.disconnect();
    zoomed?.removeEventListener("resize", update);
    for (const row of visible) row.style.willChange = "";
    for (const parts of layered.values()) for (const part of parts) unlayer(part);
    layered.clear();
  };
}
