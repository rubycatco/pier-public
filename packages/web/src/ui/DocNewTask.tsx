import { useCallback, useState, type ReactNode } from "react";

import type { DocDto } from "@pier/shared/protocol";

import { docTaskSource, type DocPassage, type DocTaskSource } from "../tasks/docTaskSource.ts";
import { toasts } from "./kit.tsx";
import { NewTaskDialog } from "./NewTaskDialog.tsx";
import { usePageIntent } from "./pageIntents.ts";

/**
 * New Tasks made on a Doc's page (T-897): from a selected passage (the selection bar's `Task`), or with `c` and the
 * palette's New Task, which the page takes over while it is on screen. Either way the dialog starts from the Doc.
 */
export function useDocNewTask(doc: DocDto | undefined, content: string): { start(passage?: DocPassage): void; readonly view: ReactNode } {
  const [made, setMade] = useState<{ readonly serial: number; readonly source: DocTaskSource; readonly open: boolean }>();

  const start = useCallback(
    (passage?: DocPassage) => {
      if (doc === undefined) return;
      const source = docTaskSource({ ref: doc.ref, status: doc.status, home: doc.home, content }, passage);
      setMade((previous) => ({ serial: (previous?.serial ?? 0) + 1, source, open: true }));
      window.getSelection()?.removeAllRanges();
    },
    [doc, content],
  );
  usePageIntent("new-task", () => start());

  const view =
    made === undefined ? null : (
      <NewTaskDialog
        key={made.serial}
        open={made.open}
        source={made.source}
        onClose={() => setMade((current) => current && { ...current, open: false })}
        onCreated={(ref, title) => toasts.add({ title: `Added ${ref}`, description: title, timeout: 4000 })}
      />
    );
  return { start, view };
}
