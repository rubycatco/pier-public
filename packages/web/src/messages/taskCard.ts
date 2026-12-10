/**
 * The card a Task leaves where it was asked for (the server's
 * `tasks/projection.ts`): a line of Pier's own about the Task, then what
 * someone wrote, a conclusion or a question, and for a Task that waits, where
 * to answer. Only the middle is anyone's Markdown.
 */

import { whereToAnswer, type TaskStatus } from "@pier/shared/protocol";

export interface TaskCardWords {
  /** How the Task stands, and its title: Pier's words, shown as they are. */
  readonly headline: string;
  /** The conclusion or the question, as its writer wrote it. */
  readonly detail: string | undefined;
  /** Where to answer a Task that waits. */
  readonly where: string | undefined;
}

/** How the Task stood when it reported: `open` is a Task just made, in todo or the backlog. */
export type ProjectedStatus = "open" | "waiting" | "done" | "canceled";

export interface ParsedProjection extends TaskCardWords {
  /** Upper-case Task reference (`T-42`), from the message metadata or headline. */
  readonly ref: string | undefined;
  /** Short action phrase (`was created for @scout`, `is done`, `was canceled`, `waits for approval`, `waits for an answer`). */
  readonly action: string | undefined;
  /** The Task's title as written in the projection's headline. */
  readonly title: string | undefined;
  readonly projectedStatus: ProjectedStatus | undefined;
  readonly projectedWaitingOn: "approval" | "answer" | undefined;
  /** Single-paragraph plain-text preview of `detail` for collapsed rows. */
  readonly preview: string | undefined;
}

const HEADLINE_PATTERN =
  /^(T-[1-9]\d{0,14})\s+(waits for a person's (approval|answer)|is done|was canceled|was created(?: for @[a-z0-9][a-z0-9_-]{0,31})?):\s*(.*)$/i;

export function taskCardWords(content: string, taskRef: string | undefined): TaskCardWords {
  const [headline = "", ...rest] = content.split("\n");
  const last = taskRef === undefined ? undefined : whereToAnswer(taskRef);
  const where = rest.length > 0 && rest.at(-1) === last ? last : undefined;
  const detail = (where === undefined ? rest : rest.slice(0, -1)).join("\n");
  return { headline, detail: detail.trim() === "" ? undefined : detail, where };
}

/** Condenses Markdown detail into a clean single-line text preview for collapsed rows. */
export function summarizeProjectionDetail(detail: string | undefined): string | undefined {
  if (detail === undefined) return undefined;
  const stripped = detail
    .replace(/```([a-z0-9_-]*)\n[\s\S]*?```/gi, (_, lang: string) =>
      lang.toLowerCase() === "mermaid" ? " [diagram] " : " [code] ",
    )
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, (_, alt: string) => (alt.trim() === "" ? " [attachment] " : ` [${alt.trim()}] `))
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^#{1,6}[ \t]+/gm, "")
    .replace(/^[ \t]*>[ \t]?/gm, "")
    .replace(/^[ \t]*(?:[-*+]|\d+\.)[ \t]+/gm, " · ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/(\*\*|__|~~)([^*_~]+)\1/g, "$2")
    .replace(/\s+/g, " ")
    .replace(/^(?:·\s*)+/, "")
    .replace(/(?:\s*·){2,}/g, " ·")
    .trim();
  return stripped === "" ? undefined : stripped;
}

/** Structured fields of a Task projection message, falling back gracefully when unrecognized. */
export function parseProjection(content: string, taskRef: string | undefined): ParsedProjection {
  const words = taskCardWords(content, taskRef);
  const preview = summarizeProjectionDetail(words.detail);
  const match = HEADLINE_PATTERN.exec(words.headline);
  if (match === null) {
    return {
      ...words,
      ref: taskRef?.toUpperCase(),
      action: undefined,
      title: undefined,
      projectedStatus: undefined,
      projectedWaitingOn: undefined,
      preview,
    };
  }
  const [, parsedRef = "", verb = "", rawWaitingOn, title = ""] = match;
  const normalizedVerb = verb.toLowerCase();
  const waitingOn =
    rawWaitingOn?.toLowerCase() === "approval"
      ? "approval"
      : rawWaitingOn?.toLowerCase() === "answer"
        ? "answer"
        : undefined;
  const projectedStatus: ProjectedStatus = normalizedVerb.startsWith("was created")
    ? "open"
    : normalizedVerb === "is done"
      ? "done"
      : normalizedVerb === "was canceled"
        ? "canceled"
        : "waiting";
  const action =
    projectedStatus === "open"
      ? verb
      : projectedStatus === "done"
        ? "is done"
        : projectedStatus === "canceled"
          ? "was canceled"
          : waitingOn === "approval"
            ? "waits for approval"
            : "waits for an answer";
  return {
    ...words,
    ref: (taskRef ?? parsedRef).toUpperCase(),
    action,
    title,
    projectedStatus,
    projectedWaitingOn: waitingOn,
    preview,
  };
}

/**
 * Whether a report's row adds how the Task stands now: when that is no longer what it reported. A Task that
 * reported being made is still as it reported while in todo or the backlog; one that waits always shows it.
 */
export function showsLiveStatus(
  projected: ProjectedStatus | undefined,
  live: TaskStatus | undefined,
  superseded: boolean,
): boolean {
  if (superseded || projected === undefined || live === undefined) return false;
  if (projected === "open") return live !== "todo" && live !== "backlog";
  return live !== projected || projected === "waiting";
}
