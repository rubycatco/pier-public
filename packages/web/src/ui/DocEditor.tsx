import { markdown } from "@codemirror/lang-markdown";
import { Compartment, EditorSelection, EditorState, Text, Transaction } from "@codemirror/state";
import { EditorView, minimalSetup } from "codemirror";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useLayoutEffect, useRef, useState, type MutableRefObject, type RefObject } from "react";

import { caretAt, renderedBlock, type EditPoint, type Span } from "../docs/docBlocks.ts";
import { docCompletion } from "../docs/docCompletion.ts";
import { outlineKeys } from "../docs/docOutlineEdit.ts";
import { currentOffset, liveKeys, liveSpan, type LiveSpan } from "../docs/liveDoc.ts";
import { layIn } from "../docs/theirChanges.ts";
import type { DocReadingScope } from "../docs/toc.ts";
import { undoSteps } from "../docs/undoSteps.ts";
import { revealFold } from "./DocFolds.tsx";
import { useCompositionTracker } from "./KeyboardShortcuts.tsx";
import { scrollItself } from "./pageScroll.ts";
import { scrollerOf } from "./requestLayout.ts";
import { useSession } from "./session.ts";
import { BeforePlaced, holdBlocks, keepBlocks } from "./stillText.ts";

export interface LiveDocProps {
  readonly prose: RefObject<HTMLDivElement | null>;
  readonly scope: DocReadingScope;
  readonly point: EditPoint;
  readonly move: MutableRefObject<((point: EditPoint) => void) | undefined>;
  onPreview(text: string): void;
  onSelection(from: number, to: number): void;
}

/** What the page does in the text being written, beside the writer. */
export interface EditorHands {
  /**
   * Fits what others saved into the text, which lies on `base`; undefined while that has to wait, as when an input
   * method is composing. `lay` puts it in: no step of the writer's to undo, no focus taken, and nothing on screen moves.
   */
  fit(base: string, theirs: string): { readonly from: string; readonly next: string; lay(): void } | undefined;
}

export interface DocEditorProps extends LiveDocProps {
  readonly initial: string;
  /** The writer changed the text. */
  onChange(text: string): void;
  /** The cursor went to another block, or an input method is done: what had to wait for that may come in now. */
  onSettled(): void;
  readonly hands: MutableRefObject<EditorHands | undefined>;
  onSave(): void;
  readonly label: string;
  /** Where the Doc is kept, such as `#dev`. */
  readonly home: string | undefined;
  onFiles(files: File[]): void;
  readonly inserter: MutableRefObject<((text: string) => void) | undefined>;
  readonly readOnly?: boolean;
}

type LiveSpanPreview = LiveSpan["preview"];

/** Put the same view into the exact space taken by the selected paragraph, list item or row. */
function place(prose: HTMLElement, scope: DocReadingScope, span: Span, host: HTMLElement) {
  const covered = new Set<HTMLElement>();
  let next: HTMLElement | undefined;
  for (const leaf of prose.querySelectorAll<HTMLElement>("[data-doc-block]")) {
    const target = renderedBlock(leaf, scope);
    if (!target) continue;
    if (target.block.from > span.to) {
      next = target.element;
      break;
    }
    if (target.block.to >= span.from) covered.add(target.element);
  }
  const first = [...covered][0] ?? next;
  const row = first instanceof HTMLTableRowElement;
  const mount = document.createElement(row ? "tr" : first?.tagName === "LI" ? "li" : "div");
  mount.dataset.docSource = "";
  if (row) {
    const cell = document.createElement("td");
    cell.colSpan = first.cells.length;
    mount.append(cell);
  } else if (first?.matches("h1,h2,h3,h4,h5,h6")) mount.dataset.heading = first.tagName;
  for (const element of covered) element.dataset.docCovered = "";
  for (const el of covered) revealFold(el);
  if (first) first.before(mount);
  else host.before(mount);
  host.dataset.docStart = String(span.from);
  // Reparenting a focused contenteditable makes WebKit collapse its selection
  // at offset zero. Move the box, never the editor or its text nodes.
  const position = () => {
    const rect = mount.getBoundingClientRect();
    const page = prose.getBoundingClientRect();
    host.style.top = (rect.top - page.top) + "px";
    host.style.left = (Math.max(rect.left, page.left) - page.left) + "px";
    host.style.width = Math.min(rect.width, page.width) + "px";
    host.dataset.heading = mount.dataset.heading ?? "";
    mount.style.height = host.getBoundingClientRect().height + "px";
  };
  position();
  let frame = 0;
  const observer = new ResizeObserver(() => {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(position);
  });
  observer.observe(prose);
  observer.observe(host);
  return () => {
    observer.disconnect();
    cancelAnimationFrame(frame);
    for (const element of covered) delete element.dataset.docCovered;
    mount.remove();
  };
}

export function DocEditor(props: DocEditorProps) {
  const { initial, label, inserter, hands, readOnly = false, scope, move, prose, point } = props;
  const { api } = useSession();
  const queries = useQueryClient();
  const view = useRef<EditorView>(undefined);
  const locking = useRef(new Compartment());
  const [host] = useState(() => document.createElement("div"));
  const [preview, setPreview] = useState<LiveSpanPreview>();
  const latest = useRef(props);
  latest.current = props;
  const desiredTop = useRef(point.top);
  const ime = useCompositionTracker();
  const lastPlacement = useRef<LiveSpanPreview | undefined>(undefined);
  /** Puts what is on screen back where it was, once others' changes are drawn. */
  const settle = useRef<(() => void) | undefined>(undefined);
  /** The same for a block placed again with nothing new in the text, as when a comment comes or just before a change does. */
  const same = useRef<(() => void) | undefined>(undefined);

  /** Holds the cursor's line while it is on screen, else what the reader has scrolled to. */
  function hold(source: EditorView, before = latest.current.scope): () => void {
    const scroller = scrollerOf(prose.current);
    const topOf = () => source.coordsAtPos(source.state.selection.main.head)?.top;
    const top = topOf();
    const box = scroller?.getBoundingClientRect();
    const bottom = scroller?.querySelector("[data-save-bar]")?.getBoundingClientRect().top ?? box?.bottom ?? 0;
    if (scroller !== null && box !== undefined && top !== undefined && top >= box.top && top < bottom) {
      return () => {
        const by = (topOf() ?? top) - top;
        // Less is rounding. Set even to where it is, it could end a scroll of the reader's that still runs on.
        if (Math.abs(by) >= 1) scrollItself(scroller, scroller.scrollTop + by);
      };
    }
    const drawn = (drawnScope: DocReadingScope) => ({ prose, scope: drawnScope, content: source.state.field(liveSpan).preview.text });
    const held = holdBlocks(drawn(before));
    return () => { if (held !== undefined) keepBlocks(held, drawn(latest.current.scope)); };
  }

  useLayoutEffect(() => {
    let composed: ReturnType<typeof setTimeout> | undefined;
    host.className = "doc-editor";
    prose.current?.append(host);
    const editor = new EditorView({
      doc: Text.of(initial.split("\n")),
      selection: { anchor: Math.min(initial.length, point.pos) },
      parent: host,
      extensions: [
        EditorState.lineSeparator.of("\n"),
        liveSpan,
        docCompletion(api, queries, () => latest.current.home),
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
            get: (event) => EditorSelection.single(start, at(event)),
            update: (update) => { start = update.changes.mapPos(start); },
          };
        }),
        minimalSetup,
        markdown(),
        EditorView.lineWrapping,
        locking.current.of(EditorState.readOnly.of(readOnly)),
        EditorView.contentAttributes.of({ "aria-label": label }),
        EditorView.updateListener.of((update) => {
          const theirs = update.transactions.some((tr) => tr.annotation(Transaction.remote) === true);
          if (update.docChanged && !theirs) latest.current.onChange(update.state.doc.toString());
          if (update.selectionSet) {
            const { from, to } = update.state.selection.main;
            latest.current.onSelection(from, to);
          }
          const now = update.state.field(liveSpan).preview;
          if (now !== update.startState.field(liveSpan).preview) {
            latest.current.onPreview(now.text);
            setPreview(now);
            if (!theirs) latest.current.onSettled();
          }
        }),
        EditorView.domEventHandlers({
          compositionstart: ime.onCompositionStart,
          compositionend: () => {
            ime.onCompositionEnd();
            // CodeMirror takes the composed words in up to 50 ms later.
            clearTimeout(composed);
            composed = setTimeout(() => {
              composed = undefined;
              latest.current.onSettled();
            }, 80);
          },
          keyup: ime.onKeyUp,
          blur: ime.onBlur,
          paste: (event) => taken(event.clipboardData?.files),
          drop: (event) => taken(event.dataTransfer?.files),
        }),
      ],
    });
    function taken(files: FileList | undefined): boolean {
      const list = [...(files ?? [])];
      if (list.length === 0) return false;
      latest.current.onFiles(list);
      return true;
    }
    move.current = ({ pos, top, extend }) => {
      if (editor.composing || editor.state.readOnly) return;
      const head = currentOffset(editor.state, pos);
      desiredTop.current = top;
      editor.dispatch({ selection: { anchor: extend ? editor.state.selection.main.anchor : head, head }, userEvent: "select.pointer" });
      editor.focus();
    };
    hands.current = {
      fit(base, theirs) {
        if (editor.compositionStarted || composed !== undefined) return undefined;
        const { state } = editor;
        const { anchor, head, from, to } = state.selection.main;
        const text = state.doc.toString();
        const laid = layIn(base, theirs, text, { from, to }, undoSteps(state));
        return laid && {
          from: text,
          next: laid.text,
          lay() {
            settle.current = hold(editor);
            editor.dispatch({
              changes: [...laid.changes],
              selection: { anchor: anchor + laid.shift, head: head + laid.shift },
              annotations: [Transaction.addToHistory.of(false), Transaction.remote.of(true)],
            });
          },
        };
      },
    };
    inserter.current = (text) => {
      if (editor.state.readOnly) return;
      const at = editor.state.selection.main.head;
      const line = editor.state.doc.lineAt(at);
      const before = at === line.from ? "" : "\n";
      const after = at === line.to ? "" : "\n";
      editor.dispatch({ changes: { from: at, insert: `${before}${text}${after}` }, selection: { anchor: at + before.length + text.length } });
      editor.focus();
    };
    // Capture even during composition, when CodeMirror deliberately ignores key bindings.
    const shortcut = (event: KeyboardEvent) => {
      if ((!event.metaKey && !event.ctrlKey) || event.altKey || event.shiftKey || event.key.toLowerCase() !== "s") return;
      // What is open under a line is saved from there.
      if (event.target instanceof Element && event.target.closest("[data-doc-under]")) return;
      event.preventDefault();
      if (!event.repeat && !ime.isComposingKey(event) && !editor.composing) latest.current.onSave();
    };
    const reader = host.closest<HTMLElement>(".doc-reader") ?? host;
    reader.addEventListener("keydown", shortcut, true);
    view.current = editor;
    setPreview(editor.state.field(liveSpan).preview);
    return () => {
      clearTimeout(composed);
      move.current = undefined;
      hands.current = undefined;
      inserter.current = undefined;
      view.current = undefined;
      reader.removeEventListener("keydown", shortcut, true);
      editor.destroy();
      host.remove();
    };
  }, []);

  useLayoutEffect(() => {
    const root = prose.current;
    const editor = view.current;
    if (!root || !preview || !editor) return;
    const restore = place(root, scope, preview, host);
    const scroll = root.closest("article")!;
    const scroller = getComputedStyle(scroll).overflowY === "auto" ? scroll : scroll.closest(".doc-reader")!;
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
      const bounds = scroller.getBoundingClientRect();
      const bar = scroller.querySelector("[data-save-bar]")?.getBoundingClientRect();
      const bottom = Math.min(bounds.bottom, bar?.top ?? bounds.bottom);
      const desired = Math.max(bounds.top + 2, Math.min(top ?? cursor.top, bottom - (cursor.bottom - cursor.top) - 6));
      scrollItself(scroller, scroller.scrollTop + cursor.top - desired);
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
