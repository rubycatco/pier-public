import { useQueryClient } from "@tanstack/react-query";
import { useRef, useState, type RefObject } from "react";

import { ApiError } from "../api/client.ts";
import { deletedThreadNotice } from "../messages/deletedThreadNotice.ts";
import { syncDeletedThread } from "../messages/threadDeletion.ts";
import { ALERT, DANGER_BUTTON, QUIET_BUTTON } from "./bits.tsx";
import { ModalDialog, toasts } from "./kit.tsx";
import { messageOf, useSession } from "./session.ts";

export function DeleteThreadDialog({
  id, parent, seq, label, replies, opener, onClose,
}: {
  readonly id: string;
  readonly parent: string;
  readonly seq: number;
  readonly label: string;
  readonly replies: number;
  readonly opener: RefObject<HTMLButtonElement | null>;
  onClose(): void;
}) {
  const { api } = useSession();
  const queries = useQueryClient();
  const cancel = useRef<HTMLButtonElement>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();
  const remove = async () => {
    if (busy) return;
    setBusy(true);
    setProblem(undefined);
    try {
      const result = await api.deleteThread(id);
      // The socket may have already closed this pane, or the user may have switched to another one.
      void syncDeletedThread(api, queries, result.conversation_id, result.root_seq, result.event);
      toasts.add({
        title: "Thread deleted",
        description: deletedThreadNotice(result),
        ...(result.files_not_removed > 0 && { type: "error", priority: "high" as const }),
      });
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) {
        if (await syncDeletedThread(api, queries, parent, seq).catch(() => false)) return;
      }
      setProblem(messageOf(error));
      setBusy(false);
    }
  };

  return (
    <ModalDialog
      open
      title={`Delete thread ${label}?`}
      subtitle={`${replies === 1 ? "1 reply" : `${replies} replies`}. This cannot be undone.`}
      initialFocus={cancel}
      finalFocus={opener}
      onClose={() => { if (!busy) onClose(); }}
      footer={
        <div className="flex shrink-0 justify-end gap-2 border-t border-ink-200 px-4 py-3 dark:border-ink-700">
          <button type="button" ref={cancel} className={QUIET_BUTTON} disabled={busy} onClick={onClose}>Cancel</button>
          <button type="button" className={DANGER_BUTTON} disabled={busy} onClick={() => void remove()}>
            {busy ? "Deleting…" : "Delete thread"}
          </button>
        </div>
      }
    >
      <div className="space-y-3 px-4 py-3 text-sm leading-5">
        <p>
          Pier will replace the first message with “deleted a thread” and remove its original text.
          {" "}All replies and updates will be deleted.
        </p>
        <p>
          Pier will delete files linked only here and keep files linked elsewhere.
          Deleted files may be recoverable from the storage bucket for up to 7 days.
        </p>
        <p>Tasks created from these messages will stay, but will lose their links to the messages.</p>
        <p>
          <strong>What agents already read stays</strong> in their sessions, Run transcripts and notes.
          Pier cannot delete it from those places.
        </p>
        {problem && <p role="alert" className={ALERT}>{problem}</p>}
      </div>
    </ModalDialog>
  );
}
