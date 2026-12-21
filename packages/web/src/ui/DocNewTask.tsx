import { useCallback, useContext } from "react";

import type { DocDto } from "@pier/shared/protocol";

import { docTaskSource, type DocPassage } from "../tasks/docTaskSource.ts";
import { InsidePane } from "./PaneContext.ts";
import { NewTaskContext } from "./session.ts";
import { usePageIntent } from "./pageIntents.ts";

/**
 * New Tasks made on a Doc's page (T-897): from a selected passage (the selection bar's `Task`), or with `c` and the
 * palette's New Task, which the page takes over while it is on screen. Either way the dialog starts from the Doc.
 */
export function useDocNewTask(doc: DocDto | undefined, content: string): (passage?: DocPassage) => void {
  const open = useContext(NewTaskContext);
  const inside = useContext(InsidePane);

  const start = useCallback(
    (passage?: DocPassage) => {
      if (doc === undefined) return;
      const source = docTaskSource({ ref: doc.ref, status: doc.status, home: doc.home, content }, passage);
      open({ start: { kind: "doc", home: doc.home, source, passageStart: passage?.start } });
      window.getSelection()?.removeAllRanges();
    },
    [open, doc, content],
  );
  usePageIntent(doc === undefined ? undefined : inside ? "new-task-in-pane" : "new-task", () => start());

  return start;
}
