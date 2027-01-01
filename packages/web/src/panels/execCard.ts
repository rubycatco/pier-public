/** What the card of executors (`pier exec`) says of each, apart from how it looks (T-2544). */

import { formatDuration, type PanelModelRunDto } from "@pier/shared/protocol";

import { costParts } from "../agents/agentUsage.ts";

/** How much of a report's first line stands on the card before the report is opened. */
const LEAD_LENGTH = 300;

/** `8 min · $0.42 · laptop`: how long it took, what it cost and where it ran. */
export function execRunFacts({ started_at: from, ended_at: to, cost, runner_name: computer }: PanelModelRunDto): string {
  const { main, note } = cost === undefined ? { main: undefined, note: null } : costParts(cost);
  return [
    ...(to === null ? [] : [formatDuration(Math.max(0, Date.parse(to) - Date.parse(from)) / 1_000)]),
    // A cost nobody can tell is said, not left out: it was not free.
    main === undefined || cost?.usd == null ? "cost not known" : `${main}${note === null ? "" : ` (${note})`}`,
    ...(computer === null ? [] : [computer]),
  ].join(" · ");
}

/** A line that is one picture and nothing else, as the server writes those an executor handed over (server/src/execs/madePictures.ts). */
const MADE_PICTURE = /^!\[(?:[^\]\\]|\\.)*\]\(\/api\/attachments\/[^\s()]+\)$/;

/** A report and the pictures it ends with, both as Markdown: a picture is what was asked for, so it stands on the card before the report is opened. */
export function partsOfReport(body: string | null | undefined): { readonly text: string; readonly pictures: string } {
  const lines = (body ?? "").trimEnd().split("\n");
  let from = lines.length;
  for (let at = lines.length - 1; at >= 0 && (lines[at]!.trim() === "" || MADE_PICTURE.test(lines[at]!)); at -= 1) if (lines[at]!.trim() !== "") from = at;
  return { text: lines.slice(0, from).join("\n").trimEnd(), pictures: lines.slice(from).join("\n") };
}

const withoutMarks = (line: string): string => line.trim().replace(/^#{1,6}(?:\s+|$)/, "").replaceAll("**", "").trim();

/**
 * The report's first line, which is asked to say what the model concludes, without the marks of a heading or of bold. A line
 * of marks alone (`****`, `---`) is passed over. Empty when no line has a word, which does not mean that there is no report.
 */
export function reportLead(body: string | null | undefined): string {
  const plain = (body ?? "").split("\n").map(withoutMarks).find((line) => /[\p{L}\p{N}]/u.test(line)) ?? "";
  return plain.length > LEAD_LENGTH ? `${plain.slice(0, LEAD_LENGTH - 1).trimEnd()}…` : plain;
}

/**
 * Why there is no transcript to show of an executor, when there will be none: its computer has no file of it
 * (`total` 0), or is gone from Pier (`error`, a code of the API). Undefined while it is read, when there is one, and when
 * reading it failed in a way that may pass, which says so itself.
 */
export function transcriptMissing({ runner_name: computer }: PanelModelRunDto, total: number | undefined, error: string | undefined): string | undefined {
  if (error === "RUN_NOT_FOUND") return "The computer that kept this transcript is no longer in Pier.";
  if (total !== 0) return undefined;
  return `${computer ?? "Its computer"} has no transcript of this call. A transcript is kept for 30 days, and a model that never started has none.`;
}
