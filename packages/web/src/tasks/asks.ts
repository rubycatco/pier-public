/**
 * What a Task asks now (T-1155). It can ask several things at once, each answered, approved or put to someone on its own.
 * The page reads them here and nowhere else, as one Task for each: that Task, whose `waiting_*` name the one ask. What
 * shows or answers a request takes one of these, so it needs to know nothing of the others.
 */

import type { TaskDto } from "@pier/shared/protocol";

/** Older servers leave out `asks`, and the Task's own `waiting_*` then say all there is. */
export type Asking = Pick<TaskDto, "status" | "asks">;

const split = new WeakMap<Asking, readonly Asking[]>();

/**
 * The Task once for each thing it asks, the oldest first; none unless it waits. One that asks a single thing, or waits
 * for something outside Pier, is itself. The same Task gives the same objects, so they can be compared.
 */
export function asksOf<T extends Asking>(task: T): readonly T[] {
  if (task.status !== "waiting") return [];
  const { asks } = task;
  if (asks === undefined || asks.length < 2) return [task];
  let each = split.get(task) as readonly T[] | undefined;
  if (each === undefined) {
    each = asks.map((ask) => ({ ...task, ...ask, asks: [ask] }));
    split.set(task, each);
  }
  return each;
}

/** The agents the Task asks something, each once, the first asked first. */
export const agentsAsked = (task: Asking & Pick<TaskDto, "waiting_for" | "waiting_for_kind">): string[] =>
  [...new Set(asksOf(task).flatMap((ask) => (ask.waiting_for_kind === "agent" && ask.waiting_for !== null ? [ask.waiting_for] : [])))];

/**
 * The one thing `now` asks someone, when that was the only thing `before` asked them too: put anew, it takes the place of
 * the one before. Undefined with several, as what is left had been asked all along.
 */
export function askInPlaceOf(before: TaskDto, asked: string | null, now: TaskDto): TaskDto | undefined {
  const [was, ...others] = asksOf(before).filter((ask) => ask.waiting_for === asked);
  const [ask, ...more] = asksOf(now).filter((each) => each.waiting_for === asked);
  return was !== undefined && others.length + more.length === 0 ? ask : undefined;
}
