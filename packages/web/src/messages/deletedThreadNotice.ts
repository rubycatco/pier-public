import type { DeleteThreadResponse } from "@pier/shared/protocol";

const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;

export function deletedThreadNotice(result: Pick<DeleteThreadResponse, "messages" | "attachments" | "attachments_kept" | "files_not_removed" | "tasks_unlinked">): string {
  const { messages, attachments, attachments_kept: kept, files_not_removed: failed, tasks_unlinked: tasks } = result;
  return [
    `Deleted ${count(messages, "message")} in the thread${attachments ? ` and ${count(attachments, "attachment")}` : ""}.`,
    kept && `Kept ${count(kept, "shared file")}.`,
    tasks && `Unlinked ${count(tasks, "Task")}.`,
    failed && `Could not remove ${count(failed, "file")} from storage.`,
  ].filter(Boolean).join(" ");
}
