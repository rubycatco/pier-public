/**
 * What a Task reported in the thread it came from (`projection.ts`), as one line to read without opening the thread
 * (T-1051): under the thread's message in its channel (`conversations/listThreads.ts`) and in Activity
 * (`inbox/getInbox.ts`). Both read it here, so they say the same.
 */

import { summarizeThreadTopic, whereToAnswer, type TaskReportDto } from "@pier/shared/protocol";

/** What is read of a report from the database to make its line: enough for the Markdown around its text. */
export const REPORT_SOURCE_CHARS = 1_000;
/** What its line keeps of a result or a question: about two lines' width on a phone, in Chinese too. */
const REPORT_CHARS = 120;

/** A `projection` message as Postgres sends it in a JSON object. */
export interface ReportRow {
  readonly seq: number | string;
  readonly task_ref: string | null;
  readonly task_status: string | null;
  readonly content: string;
}

/** A `projection` message taken apart: how the Task stood, its title, and what was written of it, `""` when nothing was. */
export interface ReportParts extends Pick<TaskReportDto, "task_ref" | "status" | "waiting_on"> {
  readonly title: string;
  readonly detail: string;
}

/** Undefined for the report at creation, which says nothing of how the work went. */
export function reportPartsOf(row: Omit<ReportRow, "seq">): ReportParts | undefined {
  const { task_ref: ref, task_status: status } = row;
  if (ref === null || (status !== "done" && status !== "canceled" && status !== "waiting")) return undefined;
  const [headline = "", ...rest] = row.content.split("\n");
  const where = status === "waiting" && rest.at(-1) === whereToAnswer(ref);
  const parts = {
    task_ref: ref,
    title: headline.slice(headline.indexOf(": ") + 2),
    detail: (where ? rest.slice(0, -1) : rest).join("\n").trim(),
  };
  if (status !== "waiting") return { ...parts, status };
  return { ...parts, status, waiting_on: /^\S+ waits for a person's approval: /.test(headline) ? "approval" : "answer" };
}

/**
 * The report a `projection` message holds: the opening of the result or the question, or the Task's title when nobody
 * wrote any. Undefined for the one at creation.
 */
export function taskReportOf(row: ReportRow): TaskReportDto | undefined {
  const parts = reportPartsOf(row);
  if (parts === undefined) return undefined;
  const { title, detail, ...report } = parts;
  const words = detail.replace(/^\s*TL;DR:\s+(?=.)/i, "");
  return { seq: Number(row.seq), ...report, text: summarizeThreadTopic(words, REPORT_CHARS) ?? summarizeThreadTopic(title, REPORT_CHARS) ?? "" };
}
