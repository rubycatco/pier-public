/** The tab shows quiet, working or attention in increasing order of priority. */

import { inboxAttention, type InboxResponse, type RunDto, type TaskDto } from "@pier/shared/protocol";

export const STATIC_FAVICON_HREF = "/favicon.svg";

/** The first dot in the Morse letter P (.--.) is the beacon. The path draws the other three symbols. */
export const SMALL_CALLSIGN = {
  tile: "M3 0H13V1H15V3H16V13H15V15H13V16H3V15H1V13H0V3H1V1H3Z",
  path: "M7 3H14V5H13V6H12V7H7ZM4 9H9V13H2V11H3V10H4ZM11 9H13V10H14V12H13V13H11V12H10V10H11Z",
  dot: "M3 3H5V4H6V6H5V7H3V6H2V4H3Z",
};

export type BeaconFaviconState = "quiet" | "working" | "attention";

export interface BeaconFaviconInput {
  readonly inbox: InboxResponse | undefined;
  readonly runs: readonly Pick<RunDto, "status">[] | undefined;
  readonly waitingOnMeTasks?: readonly Pick<TaskDto, "status" | "waiting_on" | "waiting_later_until">[] | undefined;
}

const TILE_FILL = "#482138";

export const BEACON_FAVICON_COLORS: Readonly<Record<BeaconFaviconState, string>> = {
  quiet: "#8597a0",
  working: "#ca9bff",
  attention: "#ff7781",
};

/** Something waits on the reader, as the title counts it (T-1186); the Tasks waiting on them until the inbox loads. */
function needsAttention({ inbox, waitingOnMeTasks }: BeaconFaviconInput): boolean {
  if (inbox !== undefined) {
    const { count, capped } = inboxAttention(inbox);
    return count > 0 || capped;
  }
  return waitingOnMeTasks?.some((task) =>
    task.status === "waiting" && (task.waiting_on === "answer" || task.waiting_on === "approval") && task.waiting_later_until == null) === true;
}

/** Resolves the harbour beacon state with `attention` > `working` > `quiet` priority. */
export function deriveBeaconFaviconState(input: BeaconFaviconInput): BeaconFaviconState {
  if (needsAttention(input)) return "attention";
  if (input.runs?.some((run) => run.status !== "idle") === true) {
    return "working";
  }
  return "quiet";
}

/** Keep the signal visible at 16px. Attention adds a one-pixel ring around the center dot. */
const BEACON_PATHS: Record<BeaconFaviconState, string> = {
  quiet: "M3 4H5V6H3Z",
  working: SMALL_CALLSIGN.dot,
  attention: "M2 2H5V3H6V6H5V7H2V6H1V3H2ZM2 3H5V6H2ZM3 4H4V5H3Z",
};

export function buildBeaconFaviconSvg(state: BeaconFaviconState): string {
  const { tile, path } = SMALL_CALLSIGN;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" shape-rendering="crispEdges"><path fill="${TILE_FILL}" d="${tile}"/><path fill="#ffece3" d="${path}"/><path fill-rule="evenodd" fill="${BEACON_FAVICON_COLORS[state]}" d="${BEACON_PATHS[state]}"/></svg>`;
}

/** Encodes the dynamic beacon SVG as a CSP-safe `data:image/svg+xml` URL. */
export function beaconFaviconDataUrl(state: BeaconFaviconState): string {
  return `data:image/svg+xml,${encodeURIComponent(buildBeaconFaviconSvg(state))}`;
}

export interface FaviconLinkLike {
  getAttribute(name: string): string | null;
  setAttribute(name: string, value: string): void;
}

export interface FaviconDocumentLike {
  readonly head?: { appendChild(node: FaviconLinkLike): unknown } | null | undefined;
  querySelector(selectors: string): FaviconLinkLike | null;
  createElement(tagName: "link"): FaviconLinkLike;
}

function appendIconLink(doc: Document | FaviconDocumentLike): FaviconLinkLike | null {
  if (doc.head == null) return null;
  if (typeof Document !== "undefined" && doc instanceof Document) {
    const created = doc.createElement("link");
    created.setAttribute("rel", "icon");
    doc.head.appendChild(created);
    return created;
  }
  const fake = doc as FaviconDocumentLike;
  const created = fake.createElement("link");
  created.setAttribute("rel", "icon");
  fake.head?.appendChild(created);
  return created;
}

function writeFaviconHref(
  doc: Document | FaviconDocumentLike | undefined,
  href: string,
  createIfMissing: boolean,
): void {
  if (doc === undefined) return;
  let link: FaviconLinkLike | null = doc.querySelector('link[rel="icon"]');
  if (link === null) {
    if (!createIfMissing) return;
    link = appendIconLink(doc);
    if (link === null) return;
  }
  if (link.getAttribute("type") !== "image/svg+xml") {
    link.setAttribute("type", "image/svg+xml");
  }
  if (link.getAttribute("href") !== href) {
    link.setAttribute("href", href);
  }
}

/** Updates `<link rel="icon">` to the inline-SVG data URL for `state`. */
export function applyBeaconFavicon(
  doc: Document | FaviconDocumentLike | undefined,
  state: BeaconFaviconState,
): void {
  writeFaviconHref(doc, beaconFaviconDataUrl(state), true);
}

/** Restores `<link rel="icon">` back to the static `/favicon.svg` asset. */
export function restoreStaticFavicon(doc: Document | FaviconDocumentLike | undefined): void {
  writeFaviconHref(doc, STATIC_FAVICON_HREF, false);
}
