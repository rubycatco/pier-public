import { history, redo, undo } from "@codemirror/commands";
import { StateEffect, type EditorState, type StateCommand } from "@codemirror/state";

import type { UndoStep, UndoSteps } from "./theirChanges.ts";

/** What undo and redo would do from here, tried out on the text and its history alone, without what draws them. */
export function undoSteps(state: EditorState): UndoSteps {
  const bare = state.update({ effects: StateEffect.reconfigure.of(history()) }).state;
  return { undo: walk(undo, bare), redo: walk(redo, bare) };
}

function walk(command: StateCommand, from: EditorState): UndoStep[] {
  const steps: UndoStep[] = [];
  let state = from;
  const dispatch: Parameters<StateCommand>[0]["dispatch"] = (tr) => {
    steps.push({ changes: tr.changes, before: tr.startState.doc, text: tr.newDoc });
    state = tr.state;
  };
  while (command({ state, dispatch }));
  return steps;
}
