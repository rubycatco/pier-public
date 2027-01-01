import { EditorView } from "@codemirror/view";
import { useQueryClient } from "@tanstack/react-query";
import { useRef, useState, type MutableRefObject, type RefObject } from "react";

import type { EditPoint, Span } from "@pier/editor/docBlocks";
import { LiveEditor, type EditorHandle, type LiveEditorProps } from "@pier/editor/LiveEditor";
import type { Format } from "@pier/editor/liveWrite";
import { undoSteps } from "@pier/editor/undoSteps";
import "@pier/editor/editor.css";

import { docCompletion } from "../docs/docCompletion.ts";
import { changesBetween, cutDoc, layIn } from "../docs/theirChanges.ts";
import type { DocReadingScope } from "../docs/toc.ts";
import { revealFold } from "./DocFolds.tsx";
import { useCompositionTracker } from "./KeyboardShortcuts.tsx";
import { scrollItself } from "./pageScroll.ts";
import { scrollerOf } from "./requestLayout.ts";
import { useSession } from "./session.ts";
import { holdBlocks, keepBlocks } from "./stillText.ts";

export interface LiveDocProps {
  readonly prose: RefObject<HTMLDivElement | null>;
  readonly scope: DocReadingScope;
  readonly point: EditPoint;
  readonly move: MutableRefObject<((point: EditPoint) => void) | undefined>;
  /** Makes the words selected in the editor bold, a link… */
  readonly format: MutableRefObject<((what: Format) => void) | undefined>;
  onPreview(text: string): void;
  onSelection(from: number, to: number): void;
  /** The words selected in the text being written, while the writer is in it. */
  onWriting(selected: Span | undefined): void;
}

/** What the page does in the text being written, beside the writer. */
export interface EditorHands {
  /**
   * Fits what others saved into the text, which lies on `base`; undefined while that has to wait, as when an input
   * method is composing. `lay` puts it in: no step of the writer's to undo, no focus taken, and nothing on screen moves.
   */
  fit(base: string, theirs: string): { readonly from: string; readonly next: string; lay(): void } | undefined;
  /** Puts this in place of the text as `lay` does, whatever undo then makes of it. */
  put(text: string): void;
  /** An input method is composing, or its words are not in the text yet. */
  composing(): boolean;
  /** Ticks the to-do that begins at `pos` in the text as the page draws it, or takes the tick away. */
  tick(pos: number): void;
  undo(): void;
  /** Opens the list `/` opens. */
  offerBlocks(): void;
}

export interface DocEditorProps extends LiveDocProps {
  readonly initial: string;
  /** The writer changed the text. */
  onChange(text: string): void;
  /** The editor is there, the cursor went to another block, or an input method is done: what had to wait for that may come in now. */
  onSettled(): void;
  readonly hands: MutableRefObject<EditorHands | undefined>;
  onSave(): void;
  readonly label: string;
  /** Where the Doc is kept, such as `#dev`. */
  readonly home: string | undefined;
  onFiles(files: File[]): void;
  /** Asks for files to put in, which `/` then offers. */
  readonly onPickFiles?: (() => void) | undefined;
  readonly inserter: MutableRefObject<((text: string) => void) | undefined>;
  readonly readOnly?: boolean;
}

/** What scrolls the Doc, down to the bar that lies over its end. */
function readerView(prose: HTMLElement | null): ReturnType<LiveEditorProps["viewOf"]> {
  const scroller = scrollerOf(prose);
  if (scroller === null) return undefined;
  const { top, bottom } = scroller.getBoundingClientRect();
  const bar = scroller.querySelector("[data-save-bar]")?.getBoundingClientRect().top;
  return { top, bottom: Math.min(bottom, bar ?? bottom), scroll: (by) => scrollItself(scroller, scroller.scrollTop + by) };
}

/** The editor of `@pier/editor` with what is Pier's: completion, what others save, the shortcut that saves, folds. */
export function DocEditor(props: DocEditorProps) {
  const { api } = useSession();
  const queries = useQueryClient();
  const ime = useCompositionTracker();
  const latest = useRef(props);
  latest.current = props;
  const [extensions] = useState(() => [
    docCompletion(api, queries, () => latest.current.home, () => latest.current.onPickFiles),
    EditorView.domEventHandlers({
      compositionstart: ime.onCompositionStart,
      compositionend: ime.onCompositionEnd,
      keyup: ime.onKeyUp,
      blur: ime.onBlur,
    }),
  ]);

  const ready = (handle: EditorHandle) => {
    const { move, format, hands, inserter } = latest.current;
    const { view, composing, tick, offerBlocks } = handle;
    move.current = handle.move;
    format.current = handle.format;
    inserter.current = handle.insert;
    hands.current = {
      fit(base, theirs) {
        if (composing()) return undefined;
        const { anchor, head, from, to } = view.state.selection.main;
        const text = view.state.doc.toString();
        const laid = layIn(base, theirs, text, { from, to }, undoSteps(view.state));
        return laid && { from: text, next: laid.text, lay: () => handle.lay(laid.changes, anchor + laid.shift, head + laid.shift) };
      },
      put(text) {
        const changes = changesBetween(cutDoc(view.state.doc.toString()), cutDoc(text)).map(({ from, to, insert }) => ({ from, to, insert }));
        const set = view.state.changes(changes);
        const { anchor, head } = view.state.selection.main;
        handle.lay(changes, set.mapPos(anchor), set.mapPos(head));
      },
      composing,
      tick,
      undo: handle.undo,
      offerBlocks,
    };
    // Capture even during composition, when CodeMirror deliberately ignores key bindings.
    const shortcut = (event: KeyboardEvent) => {
      if ((!event.metaKey && !event.ctrlKey) || event.altKey || event.shiftKey || event.key.toLowerCase() !== "s") return;
      // What is open under a line is saved from there.
      if (event.target instanceof Element && event.target.closest("[data-doc-under]")) return;
      event.preventDefault();
      if (!event.repeat && !ime.isComposingKey(event) && !view.composing) latest.current.onSave();
    };
    const reader = view.dom.closest<HTMLElement>(".doc-reader") ?? view.dom;
    reader.addEventListener("keydown", shortcut, true);
    return () => {
      for (const each of [move, format, hands, inserter]) each.current = undefined;
      reader.removeEventListener("keydown", shortcut, true);
    };
  };

  const { prose, scope, point, initial, label, readOnly, onPreview, onChange, onSelection, onWriting, onSettled, onFiles } = props;
  return (
    <LiveEditor
      {...{ prose, scope, point, initial, label, readOnly, extensions, onPreview, onChange, onSelection, onWriting, onSettled, onFiles }}
      viewOf={readerView}
      onReady={ready}
      onCover={revealFold}
      holdPage={(before, content) => {
        const held = holdBlocks({ prose, scope: before, content });
        return (now, text) => { if (held !== undefined) keepBlocks(held, { prose, scope: now, content: text }); };
      }}
    />
  );
}
