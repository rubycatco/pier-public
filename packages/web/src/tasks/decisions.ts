/** What was approved or declined on a Task, as its panel lists it: a line for each, the newest last. */

import { plainHeadline } from "./ball.ts";
import { shortenPullRequestLinks } from "./waitingPrompt.ts";

/** This many of the latest decisions show before the reader asks for the earlier ones. */
export const LATEST_DECISIONS = 3;

/** How many earlier decisions to put away. Never just one: the button would take the room of its line. */
export function earlierDecisions(count: number): number {
  return count > LATEST_DECISIONS + 1 ? count - LATEST_DECISIONS : 0;
}

/** An address in brackets after what it leads to, as in `PR #81 (https://…)`, but not the one of a Markdown link. */
const BRACKETED_ADDRESS = /(?<!\])\s*[(（]https?:\/\/[^\s)）]+[)）]/g;

/** What was asked, in one plain line: its first sentence, without Markdown marks or addresses. */
export function decisionHeadline(request: string | null): string | null {
  return request === null ? null : plainHeadline(shortenPullRequestLinks(request.replace(BRACKETED_ADDRESS, "")));
}
