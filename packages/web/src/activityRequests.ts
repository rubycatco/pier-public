import { pullRequestLinks, summarizeThreadTopic, textWidth, type TaskDto } from "@pier/shared/protocol";

import { mayAnswer } from "./tasks/board.ts";
import { waitAge } from "./tasks/liveLabels.ts";
import { offeredOptions } from "./tasks/waitingOptions.ts";

/** Only a single, explicit pull request in the question gets its own link. Watched PRs can be unrelated. */
function pullRequest(note: string) {
  const links = pullRequestLinks(note);
  const pr = links[0];
  if (links.length !== 1 || !pr || !Number.isSafeInteger(pr.number) || pr.number <= 0 || !pr.url.startsWith("https://")) return undefined;
  // The shared parser also finds references inside other URLs and paths such as /files.
  const tokens = note.split(/[\s(（<：)）>。，、；,;!?！？]/);
  if (!tokens.some((token) => token === pr.url || token === pr.url + ".")) return undefined;
  return { href: pr.url, label: `PR #${pr.number}` };
}

/** The age is the time since this request, even when a later check-in changed the Task. */
function requestAge(task: TaskDto, now: number) {
  const age = waitAge(task, now);
  if (!age?.endsWith("h") || !task.waiting_since) return age;
  const minutes = Math.floor((now - Date.parse(task.waiting_since)) / 60_000) % 60;
  return `${age} ${String(minutes).padStart(2, "0")}m`;
}

/** One thing the reader is asked: `task` is one of `asksOf`. */
export function describeRequest(task: TaskDto, me: string, now: number) {
  const note = task.waiting_note?.trim() ?? "";
  const pr = pullRequest(note);
  // Keep Markdown labels and avoid repeating a PR number when the agent also supplied the URL.
  const preview = pr ? note.replace(/\[([^\]\n]+)\]\(([^)]+)\)/g, (link: string, label: string, url: string) => url === pr.href ? label : link)
    .replaceAll(pr.href, pr.label)
    .replace(/(PR #\d+)\s*[(（]\1[)）]/g, "$1")
    .replace(/(PR #\d+)(?!\d)(.*)\s+\1$/, "$1$2") : note;
  const prompt = summarizeThreadTopic(preview, 120);
  const questions = task.waiting_questions?.length ?? 0;
  const options = offeredOptions(task, { answerable: mayAnswer(task, me), mayDecide: false });
  // One tap sends the answer. Keep the exact question and every choice in view, tied to this specific event.
  const quick = task.waiting_event_id && !task.waiting_action && !questions && !pr &&
    note === prompt && textWidth(note) <= 72 && options.length > 0 && options.length <= 3 &&
    options.every((option) => option.detail === undefined && textWidth(option.text) <= 24) &&
    options.reduce((sum, option) => sum + textWidth(option.text), 0) <= 40
    ? { task, options } : undefined;
  return {
    task,
    note,
    since: task.waiting_since,
    age: requestAge(task, now),
    asker: task.waiting_by ?? task.assignee,
    action: task.waiting_on === "approval" ? "Review" : options.length && !questions ? "Choose" : "Answer",
    questions, prompt, pr, quick,
  };
}

export type ActivityRequest = ReturnType<typeof describeRequest>;

/**
 * A key for the row of each request, by the event that asked it. A row lasts as long as its request, whatever else the
 * Task asks. A question put in place of the only one keeps its row too: what is open there stays open, and the server
 * refuses what was chosen for the one before.
 */
export function createRequestKeys() {
  let shown = new Map<string, ReadonlyMap<string | null, string>>();
  return (tasks: readonly TaskDto[]): ReadonlyMap<TaskDto, string> => {
    const before = shown;
    const keys = new Map<TaskDto, string>();
    shown = new Map([...Map.groupBy(tasks, ({ ref }) => ref)].map(([ref, asks]) => {
      const was = before.get(ref);
      const [only] = was?.size === 1 && asks.length === 1 ? was.values() : [];
      for (const ask of asks) keys.set(ask, was?.get(ask.waiting_event_id) ?? only ?? `${ref}:${ask.waiting_event_id}`);
      return [ref, new Map(asks.map((ask) => [ask.waiting_event_id, keys.get(ask)!]))];
    }));
    return keys;
  };
}
