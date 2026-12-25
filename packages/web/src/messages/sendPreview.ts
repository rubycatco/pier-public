/**
 * Whom a draft is for, said above the box to write in before it is sent (T-1137).
 *
 * The server works it out by the rules a send goes by (`POST …/messages/preview`), so the line names whoever the
 * message's receipts would name, less archived agents. Once sent, the receipts under the message
 * say what happened. Whom a message is for depends on where it is said and on whom it names, not on the rest of its
 * words: the page asks again when the names in the draft change (`previewKey`), and when something happens that may
 * send it elsewhere (`previewFollows`), such as a Task reporting in the thread. A line is shown only for the draft's
 * key as it is now: while the answer for new names is on its way, there is none.
 */

import type { SendPreviewResponse } from "@pier/shared/protocol";

import type { SEND_PREVIEW } from "./sendPreviewQuery.ts";

/** The first part of the preview queries' keys; the live updates know it as `SEND_PREVIEW` (sendPreviewQuery.ts). */
export const PREVIEW_QUERY: typeof SEND_PREVIEW = "send-preview";

/** How long the names in a draft stay the same before the page asks whom it is for. */
export const PREVIEW_SETTLE_MS = 300;

/** At most this many handles are named on the line; the rest are counted. */
const SHOWN_HANDLES = 3;

/**
 * What decides whom a draft sent to `target` is for: where it goes and the `handles` it names (`mentionedHandles`), in
 * the order written. Undefined for a draft with no words, which is for nobody yet.
 */
export function previewKey(target: string, text: string, handles: readonly string[]): string | undefined {
  if (text.trim() === "") return undefined;
  return `${target}\n${handles.join(" ")}`;
}

export interface RecipientsLine {
  /** `quiet` names who gets it; `amber` says nobody does. */
  readonly tone: "quiet" | "amber";
  readonly text: string;
}

/**
 * The line for a preview. Undefined when it would only repeat what the place says already: in a direct conversation,
 * that it goes to the other one (`dmWith`).
 */
export function recipientsLine(preview: SendPreviewResponse, { dmWith }: { readonly dmWith?: string | undefined } = {}): RecipientsLine | undefined {
  const handles = preview.recipients.map((recipient) => recipient.handle);
  if (handles.length === 0) {
    return { tone: "amber", text: "No agent will be woken. Mention one with @." };
  }
  if (dmWith !== undefined && preview.task_ref === undefined && handles.length === 1 && handles[0] === dmWith.toLowerCase()) {
    return undefined;
  }
  const where = preview.task_ref === undefined ? "" : ` in ${preview.task_ref}`;
  return { tone: "quiet", text: `Goes to ${namesOf(handles)}${where}` };
}

/** The line for a new comment on a Doc, which notifies `handles` (docs/commentReach.ts). */
export const notifiesLine = (handles: readonly string[]): RecipientsLine =>
  handles.length === 0 ? { tone: "amber", text: "Notifies nobody. Mention someone with @." } : { tone: "quiet", text: `Notifies ${namesOf(handles)}` };

/** `@a`, `@a and @b`, `@a, @b and @c`, `@a, @b, @c and 2 more`. */
function namesOf(handles: readonly string[]): string {
  const tagged = handles.map((handle) => `@${handle}`);
  if (tagged.length === 1) return tagged[0] ?? "";
  if (tagged.length <= SHOWN_HANDLES) return `${tagged.slice(0, -1).join(", ")} and ${tagged.at(-1)}`;
  return `${tagged.slice(0, SHOWN_HANDLES).join(", ")} and ${tagged.length - SHOWN_HANDLES} more`;
}
