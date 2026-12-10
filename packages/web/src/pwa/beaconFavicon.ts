/**
 * Dynamic inline-SVG lighthouse beacon favicon reflecting harbour status at a glance:
 * - `quiet`: all caught up (calm dimmed warm ember beacon);
 * - `working`: active agent Runs at work with nothing urgent waiting on the signed-in user (harbour sky-blue beacon);
 * - `attention`: unread direct mention, unread direct message, or a `Waiting on me` Task (bright signal-orange beacon
 *   with a crisp outer beacon ring).
 */

import type { InboxResponse, RunDto, TaskDto } from "@pier/shared/protocol";

import { isDmThreadConversation } from "../routes.ts";

export const STATIC_FAVICON_HREF = "/favicon.svg";

/** Analytic 2D cove-and-pier silhouette shared with `public/favicon.svg` and `PierMark`. */
export const COVE_PIER_PATH =
  "M 7.40 3.57 V 6.30 A 3.60 3.60 0 0 0 11.00 9.90 H 14.85 A 1.45 1.45 0 0 1 14.85 12.80 H 2.43 A 9.6 9.6 0 0 1 7.40 3.57 Z M 2.88 15.00 H 21.12 A 9.6 9.6 0 0 1 19.97 17.35 H 4.03 A 9.6 9.6 0 0 1 2.88 15.00 Z M 5.54 19.10 H 18.46 A 9.6 9.6 0 0 1 5.54 19.10 Z";

export type BeaconFaviconState = "quiet" | "working" | "attention";

export interface BeaconFaviconInput {
  readonly inbox: InboxResponse | undefined;
  readonly runs: readonly Pick<RunDto, "status">[] | undefined;
  readonly waitingOnMeTasks?: readonly Pick<TaskDto, "status" | "waiting_on">[] | undefined;
}

const TILE_FILL = "#1b2029";
const PIER_FILL = "#f6f3ee";

/** Beacon colors matched to Pier's dark-ink favicon tile (`#1b2029`). */
export const BEACON_FAVICON_COLORS: Readonly<Record<BeaconFaviconState, string>> = {
  quiet: "#9a5038",
  working: "#38bdf8",
  attention: "#e8562a",
};

function hasWaitingOnMeTask(tasks: BeaconFaviconInput["waitingOnMeTasks"]): boolean {
  if (tasks === undefined) return false;
  return tasks.some((task) => task.status === "waiting" && (task.waiting_on === "answer" || task.waiting_on === "approval"));
}

function hasAttentionInInbox(inbox: InboxResponse | undefined): boolean {
  if (inbox === undefined) return false;
  if ((inbox.board?.needs_me ?? 0) > 0 || inbox.board?.needs_me_capped === true) return true;
  if (inbox.threads?.mentioned === true) return true;
  return inbox.entries.some(
    (entry) =>
      (entry.unread > 0 || entry.unread_capped) &&
      (entry.mentioned || entry.conversation.kind === "dm" || isDmThreadConversation(entry.conversation)),
  );
}

/** Resolves the harbour beacon state with `attention` > `working` > `quiet` priority. */
export function deriveBeaconFaviconState(input: BeaconFaviconInput): BeaconFaviconState {
  if (hasAttentionInInbox(input.inbox) || hasWaitingOnMeTask(input.waitingOnMeTasks)) {
    return "attention";
  }
  if (input.runs?.some((run) => run.status !== "idle") === true) {
    return "working";
  }
  return "quiet";
}

/** Builds a self-contained 32x32 inline SVG favicon using Pier's exact cove-and-pier geometry. */
export function buildBeaconFaviconSvg(state: BeaconFaviconState): string {
  const beaconColor = BEACON_FAVICON_COLORS[state];
  const outerRing =
    state === "attention"
      ? `<circle cx="16.2" cy="6.22" r="4.2" fill="none" stroke="${beaconColor}" stroke-width="1.2" stroke-opacity="0.85"/>`
      : "";
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="7" fill="${TILE_FILL}"/><g transform="translate(4 4)">${outerRing}<path d="${COVE_PIER_PATH}" fill="${PIER_FILL}"/><circle cx="16.2" cy="6.22" r="2.45" fill="${beaconColor}"/></g></svg>`;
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
