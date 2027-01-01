import type { ComponentProps } from "react";

import type { TaskDto } from "@pier/shared/protocol";

import { Markdown } from "../messages/Markdown.tsx";

/**
 * What a Task asks, wherever a page shows it. An approval is its whole note as it was written, whatever shorter `text`
 * the place has for it, so that nothing is approved, or on record as approved, that was not in sight. Any other
 * request is `text`, in Markdown.
 */
export function RequestText({ task, text, ...shown }: { readonly task: Pick<TaskDto, "waiting_on" | "waiting_note"> } & Omit<ComponentProps<typeof Markdown>, "asWritten">) {
  return task.waiting_on === "approval" ? <Markdown {...shown} text={task.waiting_note ?? text} asWritten /> : <Markdown {...shown} text={text} />;
}
