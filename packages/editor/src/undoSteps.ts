import { history, redo, undo } from "@codemirror/commands";
import { StateEffect, type ChangeSet, type EditorState, type StateCommand, type Text } from "@codemirror/state";

/** What undo and redo would each do from here, one step after another, with the text each step leaves. */
export interface UndoSteps {
  readonly undo: readonly UndoStep[];
  readonly redo: readonly UndoStep[];
}

export interface UndoStep {
  readonly changes: ChangeSet;
  readonly before: Text;
  readonly text: Text;
}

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
