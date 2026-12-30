/** The tab shows quiet, working or attention in increasing order of priority. */

import catSvg from "@pier/design/cat.svg?raw";
import { inboxAttention, type InboxResponse, type RunDto, type TaskDto } from "@pier/shared/protocol";

export const STATIC_FAVICON_HREF = "/favicon.svg";

export type BeaconFaviconState = "quiet" | "working" | "attention";

export interface BeaconFaviconInput {
  readonly inbox: InboxResponse | undefined;
  readonly runs: readonly Pick<RunDto, "status">[] | undefined;
  readonly waitingOnMeTasks?: readonly Pick<TaskDto, "status" | "waiting_on" | "waiting_later_until">[] | undefined;
}

export const BEACON_FAVICON_COLORS: Readonly<Record<BeaconFaviconState, string>> = {
  quiet: "#8597a0",
  working: "#a45cf0",
  attention: "#e83c50",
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

/** In the empty corner beside the cat's left ear. The states differ in size and shape too, not only in color. */
const BEACON_PATHS: Record<BeaconFaviconState, string> = {
  quiet: "M1 1H3V3H1Z",
  working: "M1 0H3V1H4V3H3V4H1V3H0V1H1Z",
  attention: "M0 0H4V4H0Z",
};

/** The cat of the header with a dot, on no background: the same on a light and a dark tab strip (T-2433). */
export function catWithDot(color: string, path: string): string {
  return catSvg
    .replace(/<style>.*?<\/style>/s, "")
    .replace(/>\s+</g, "><")
    .replace("</svg>", `<path fill="${color}" d="${path}"/></svg>`)
    .trim();
}

export function buildBeaconFaviconSvg(state: BeaconFaviconState): string {
  return catWithDot(BEACON_FAVICON_COLORS[state], BEACON_PATHS[state]);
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
