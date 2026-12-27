/** Which events of one batch are one event, and what two of them together ask for (T-2122). */

import { MAX_TASK_REFS_QUERIED, taskNumberOf } from "@pier/shared/protocol";

import type { ChangeEvent } from "./eventSocket.ts";

/** Any Task changed, or which of them the reader sees. */
const ANY_TASK = "task:updated";
const NAMED_TASKS = "task:updated:named";

/**
 * Events with the same key in one batch are one: so each Doc a batch names keeps its own (T-700). A `task:updated` that
 * names none has its own as well, and does not wait for the Tasks being read: their rows may be ones the reader no longer sees.
 */
export function changeKey(event: ChangeEvent): string {
  if (event.type === "task:updated") return event.task_refs === undefined ? ANY_TASK : NAMED_TASKS;
  if (event.type === "thread:deleted") return `thread:deleted:${event.thread_id}`;
  if ("conversation_id" in event) return `${event.type}:${event.conversation_id}`;
  if (event.type === "doc:updated" && event.doc_ref !== undefined) return `${event.type}:${event.doc_ref}`;
  return event.type;
}

/** The Tasks a `task:updated` names, in capitals. Undefined, so any of them, when it names none, too many or something else. */
export function namedTasks(refs: unknown): readonly string[] | undefined {
  if (!Array.isArray(refs) || refs.length === 0 || refs.length > MAX_TASK_REFS_QUERIED) return undefined;
  if (!refs.every((ref) => typeof ref === "string" && taskNumberOf(ref) !== undefined)) return undefined;
  return refs.map((ref: string) => ref.toUpperCase());
}

/** One event for two of the same key: nothing that either asks to be read again is left out. */
export function bothChanges(before: ChangeEvent | undefined, event: ChangeEvent): ChangeEvent {
  if (before === undefined) return event;
  if (event.type === "task:updated" && before.type === "task:updated") {
    return event.task_refs && before.task_refs ? { ...event, task_refs: [...new Set([...before.task_refs, ...event.task_refs])] } : { type: event.type };
  }
  if (before.type === "conv:updated" && before.wakes_changed !== false) return before;
  return event;
}

/** Puts `event` with the others of its batch. */
export function addChange(events: Map<string, ChangeEvent>, event: ChangeEvent): void {
  const key = changeKey(event);
  events.set(key, bothChanges(events.get(key), event));
  // All of them are read again: none need be named beside that.
  if (events.has(ANY_TASK)) events.delete(NAMED_TASKS);
}
