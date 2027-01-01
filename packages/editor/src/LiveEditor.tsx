import { defaultKeymap, history, historyKeymap, undo } from "@codemirror/commands";
import { Compartment, EditorSelection, EditorState, StateEffect, Text, Transaction, type Extension } from "@codemirror/state";
import { drawSelection, EditorView, highlightSpecialChars, keymap } from "@codemirror/view";
import { Component, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";

import { caretAt, type EditPoint, type Span } from "./docBlocks.ts";
import { outlineKeys } from "./docOutlineEdit.ts";
import { beingComposed, currentOffset, liveKeys, liveSpan, putsInLetters, redrawMarks, type LiveSpan } from "./liveDoc.ts";
import { joinsRoom } from "./liveHalves.ts";
import { boxAt } from "./liveLine.ts";
import { liveMarks, outsideMarks, seenSelection } from "./liveMarks.ts";
import { formatWords, liveWriting, offerBlocks, pasteWords, putInCell, writeUnder, type Format } from "./liveWrite.ts";
import type { PassageScope } from "./passages.ts";
import { place } from "./place.ts";

/** What can be seen of the text, in the window's coordinates, and how to scroll it. */
interface View {
  readonly top: number;
  readonly bottom: number;
  scroll(by: number): void;
}

/** What the page does in the text being written, beside the writer. */
export interface EditorHandle {
  readonly view: EditorView;
  /** Puts the cursor at a place in the text as the page draws it. */
  move(point: EditPoint): void;
  /** Makes the selected words bold, a link… */
  format(what: Format): void;
  /** Puts Markdown in at the cursor, on a line of its own. */
  insert(markdown: string): void;
  /** Ticks the to-do that begins at `pos` in the text as the page draws it, or takes the tick away. */
  tick(pos: number): void;
  undo(): void;
  /** Opens the list `/` opens. */
  offerBlocks(): void;
  /** An input method is composing, or its words are not in the text yet. */
  composing(): boolean;
  /** Puts in what comes from elsewhere: no step of the writer's to undo, no focus taken, and nothing on screen moves. */
  lay(changes: readonly { readonly from: number; readonly to: number; readonly insert: string }[], anchor: number, head: number): void;
}

export interface LiveEditorProps {
  /** The box the text is drawn in, with `.markdown` in it. The editor stands in it, over the block being written. */
  readonly prose: RefObject<HTMLElement | null>;
  readonly scope: PassageScope;
  /** Where to begin, when the editor opens. */
  readonly point: EditPoint;
  readonly initial: string;
  readonly label: string;
  readonly readOnly?: boolean | undefined;
  /** What the page adds to CodeMirror, such as completion. Read once, when the editor opens. */
  readonly extensions?: Extension | undefined;
  /** What scrolls around the text. */
  viewOf(prose: HTMLElement | null): View | undefined;
  /** The page has to draw this text now: the writer went to another block. */
  onPreview(text: string): void;
  /** The writer changed the text. */
  onChange(text: string): void;
  /** The editor is there. What this returns runs when it goes. */
  onReady?(handle: EditorHandle): (() => void) | void;
  onSelection?(from: number, to: number): void;
  /** The words selected in the text being written, while the writer is in it. */
  onWriting?(selected: Span | undefined): void;
  /** The editor is there, the cursor went to another block, or an input method is done: what had to wait may come in now. */
  onSettled?(): void;
  readonly onFiles?: ((files: File[]) => void) | undefined;
  /** The editor takes the place of this element, which may be folded away. */
  onCover?(element: HTMLElement): void;
  /** Holds what is on screen while the cursor is not, before others' changes are drawn; what it returns puts it back. */
  holdPage?(before: PassageScope, text: string): (now: PassageScope, text: string) => void;
}

/** Told right before React changes the page, when that places the block being written again. Only a class is. */
class BeforePlaced extends Component<{ readonly scope: PassageScope; readonly tell: (scope: PassageScope) => void }> {
  override getSnapshotBeforeUpdate(before: { readonly scope: PassageScope }): null {
    if (before.scope !== this.props.scope) this.props.tell(before.scope);
    return null;
  }

  /** React wants one beside the other. The editor puts the text back itself, once the block is in its place. */
  override componentDidUpdate(): void {}

  override render(): null {
    return null;
  }
}

/** Writes in Markdown as it reads: one CodeMirror over the block with the cursor, and the page draws the others. */
export function LiveEditor(props: LiveEditorProps) {
  const { initial, label, readOnly = false, scope, prose, point, viewOf } = props;
  const view = useRef<EditorView>(undefined);
  const locking = useRef(new Compartment());
  const [host] = useState(() => document.createElement("div"));
  const [preview, setPreview] = useState<LiveSpan["preview"]>();
  const latest = useRef(props);
  latest.current = props;
  const desiredTop = useRef(point.top);
  const lastPlacement = useRef<LiveSpan["preview"] | undefined>(undefined);
  /** Puts what is on screen back where it was, once others' changes are drawn. */
  const settle = useRef<(() => void) | undefined>(undefined);
  /** The same for a block placed again with nothing new in the text, as when a comment comes or just before a change does. */
  const same = useRef<(() => void) | undefined>(undefined);

  /** Holds the cursor's line while it is on screen, else what the reader has scrolled to. */
  function hold(source: EditorView, before = latest.current.scope): () => void {
    const seen = viewOf(prose.current);
    const topOf = () => source.coordsAtPos(source.state.selection.main.head)?.top;
    const top = topOf();
    if (seen !== undefined && top !== undefined && top >= seen.top && top < seen.bottom) {
      return () => {
        const by = (topOf() ?? top) - top;
        // Less is rounding. Set even to where it is, it could end a scroll of the reader's that still runs on.
        if (Math.abs(by) >= 1) seen.scroll(by);
      };
    }
    const text = () => source.state.field(liveSpan).preview.text;
    const back = latest.current.holdPage?.(before, text());
    return () => back?.(latest.current.scope, text());
  }

  useLayoutEffect(() => {
    let composed: ReturnType<typeof setTimeout> | undefined;
    host.className = "doc-editor";
    prose.current?.append(host);
    const opened = EditorState.create({
      doc: Text.of(initial.split("\n")),
      selection: { anchor: Math.min(initial.length, point.pos) },
      extensions: [
        EditorState.lineSeparator.of("\n"),
        liveSpan,
        latest.current.extensions ?? [],
        liveMarks,
        liveWriting,
        outlineKeys,
        liveKeys,
        // CodeMirror otherwise sees the entire collapsed suffix as one cursor stop
        // when a drag leaves the editor. Hit-test rendered words just like a click.
        EditorView.mouseSelectionStyle.of((source, down) => {
          if (down.button !== 0 || down.detail > 1) return null;
          const at = (event: MouseEvent) => {
            const { from, to } = source.state.field(liveSpan);
            const { clientX: x, clientY: y } = event;
            const leaf = document.elementFromPoint(x, y)?.closest<HTMLElement>("[data-doc-block]");
            if (leaf && prose.current?.contains(leaf)) {
              const hit = caretAt(leaf, latest.current.scope, x, y);
              if (hit) return currentOffset(source.state, hit.pos);
            }
            return Math.max(from, Math.min(to, source.posAtCoords({ x, y }, false)));
          };
          let start = down.shiftKey ? source.state.selection.main.anchor : at(down);
          return {
            get: (event) => EditorSelection.create([seenSelection(source.state, EditorSelection.range(start, at(event)))]),
            update: (update) => { start = update.changes.mapPos(start); },
          };
        }),
        highlightSpecialChars(),
        history({ joinToEvent: joinsRoom }),
        drawSelection(),
        keymap.of([...defaultKeymap, ...historyKeymap]),
        EditorView.lineWrapping,
        locking.current.of(EditorState.readOnly.of(readOnly)),
        EditorView.contentAttributes.of({ "aria-label": label }),
        EditorView.updateListener.of((update) => {
          const theirs = update.transactions.some((tr) => tr.annotation(Transaction.remote) === true);
          if (update.docChanged && !theirs) latest.current.onChange(update.state.doc.toString());
          if (update.selectionSet) {
            const { from, to } = update.state.selection.main;
            latest.current.onSelection?.(from, to);
          }
          const held = update.state.field(beingComposed) !== undefined;
          // What was selected right after a word was chosen is told once that word is drawn.
          if (update.selectionSet || update.focusChanged || held !== (update.startState.field(beingComposed) !== undefined)) {
            const { from, to, empty } = update.state.selection.main;
            latest.current.onWriting?.(empty || !update.view.hasFocus || held ? undefined : { from, to });
          }
          const now = update.state.field(liveSpan).preview;
          if (now !== update.startState.field(liveSpan).preview) {
            latest.current.onPreview(now.text);
            setPreview(now);
            if (!theirs) latest.current.onSettled?.();
          }
        }),
        EditorView.domEventHandlers({
          compositionstart: () => {
            // The next word began: drawn now, its letters would be written twice. They are drawn when it is done.
            clearTimeout(composed);
            composed = undefined;
          },
          compositionend: () => {
            // CodeMirror takes the composed words in up to 50 ms later.
            clearTimeout(composed);
            composed = setTimeout(() => {
              composed = undefined;
              editor.dispatch({ effects: redrawMarks.of(null) });
              latest.current.onSettled?.();
            }, 80);
          },
          paste: (event, source) => taken(event.clipboardData?.files) || pasteWords(source, event.clipboardData?.getData("text/plain") ?? ""),
          drop: (event) => taken(event.dataTransfer?.files),
        }),
      ],
    });
    const editor = new EditorView({ state: outsideMarks(opened), parent: host });
    if ("editContext" in editor.contentDOM && editor.contentDOM.editContext) editor.dispatch({ effects: StateEffect.appendConfig.of(putsInLetters.of(true)) });
    function taken(files: FileList | undefined): boolean {
      const list = [...(files ?? [])];
      if (list.length === 0 || latest.current.onFiles === undefined) return false;
      latest.current.onFiles(list);
      return true;
    }
    const composing = () => editor.compositionStarted || composed !== undefined;
    const handle: EditorHandle = {
      view: editor,
      composing,
      move({ pos, top, extend, under }) {
        if (editor.composing || editor.state.readOnly) return;
        if (under === true) return writeUnder(editor);
        const head = currentOffset(editor.state, pos);
        desiredTop.current = top;
        editor.dispatch({ selection: { anchor: extend ? editor.state.selection.main.anchor : head, head }, userEvent: "select.pointer" });
        editor.focus();
      },
      format: (what) => formatWords(editor, what),
      insert(text) {
        if (editor.state.readOnly) return;
        if (putInCell(editor, text)) return editor.focus();
        const at = editor.state.selection.main.head;
        const line = editor.state.doc.lineAt(at);
        const before = at === line.from ? "" : "\n";
        const after = at === line.to ? "" : "\n";
        editor.dispatch({ changes: { from: at, insert: `${before}${text}${after}` }, selection: { anchor: at + before.length + text.length } });
        editor.focus();
      },
      tick(pos) {
        const box = editor.state.readOnly || composing() ? undefined : boxAt(editor.state.doc.toString(), currentOffset(editor.state, pos));
        if (box !== undefined) editor.dispatch({ changes: { from: box, to: box + 1, insert: editor.state.sliceDoc(box, box + 1) === " " ? "x" : " " }, userEvent: "input.toggle" });
      },
      undo() {
        undo(editor);
        editor.focus();
      },
      offerBlocks: () => offerBlocks(editor),
      lay(changes, anchor, head) {
        settle.current = hold(editor);
        editor.dispatch({ changes: [...changes], selection: { anchor, head }, annotations: [Transaction.addToHistory.of(false), Transaction.remote.of(true)] });
      },
    };
    const release = latest.current.onReady?.(handle);
    view.current = editor;
    if (point.format !== undefined && !readOnly) {
      editor.dispatch({ selection: { anchor: point.pos, head: point.format.to } });
      formatWords(editor, point.format.what);
    } else if (point.under === true && !readOnly) writeUnder(editor);
    latest.current.onSettled?.();
    setPreview(editor.state.field(liveSpan).preview);
    return () => {
      clearTimeout(composed);
      release?.();
      view.current = undefined;
      editor.destroy();
      host.remove();
    };
  }, []);

  useLayoutEffect(() => {
    const root = prose.current;
    const editor = view.current;
    if (!root || !preview || !editor) return;
    const restore = place(root, scope, preview, view.current?.state.field(liveSpan).kind === "listItem", host, latest.current.onCover);
    editor.requestMeasure();
    const unmoved = same.current;
    same.current = undefined;
    if (lastPlacement.current === preview) {
      // Safari on a phone scrolls by the line's own height as it is taken out and put back (T-1828).
      unmoved?.();
      return restore;
    }
    lastPlacement.current = preview;
    const still = settle.current;
    settle.current = undefined;
    if (still !== undefined) {
      still();
      const again = requestAnimationFrame(still);
      return () => {
        cancelAnimationFrame(again);
        restore();
      };
    }
    editor.focus();
    const adjust = (top?: number) => {
      const cursor = editor.coordsAtPos(editor.state.selection.main.head);
      if (!cursor) return;
      const seen = viewOf(root);
      if (seen === undefined) return;
      const desired = Math.max(seen.top + 2, Math.min(top ?? cursor.top, seen.bottom - (cursor.bottom - cursor.top) - 6));
      seen.scroll(cursor.top - desired);
    };
    const top = desiredTop.current;
    desiredTop.current = undefined;
    adjust(top);
    const frame = requestAnimationFrame(() => adjust(top));
    return () => {
      cancelAnimationFrame(frame);
      restore();
    };
  }, [host, prose, preview, scope]);

  useEffect(() => {
    view.current?.dispatch({ effects: locking.current.reconfigure(EditorState.readOnly.of(readOnly)) });
  }, [readOnly]);

  return (
    <BeforePlaced
      scope={scope}
      tell={(before) => {
        if (view.current && lastPlacement.current === preview) same.current = hold(view.current, before);
      }}
    />
  );
}
