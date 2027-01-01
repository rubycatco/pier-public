import { useContext, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";

import { QUIET_BUTTON } from "@pier/design/bits";
import { reportFailure, SURFACE, toasts } from "@pier/design/kit";

import { blockAt, caretAt, renderedBlock, type DocBlock, type EditPoint } from "@pier/editor/docBlocks";

import { quoteForMessage } from "../docs/docPassage.ts";
import { docSelectionOffer } from "../docs/docCommentPopup.ts";
import type { DocCommentDraft } from "../docs/docCommentDrafts.ts";
import { checkQuote } from "../docs/docPage.ts";
import type { DocReadingScope } from "../docs/toc.ts";
import type { DocPassage } from "../tasks/docTaskSource.ts";
import { useEscapeLayer } from "./KeyboardShortcuts.tsx";
import { InsidePane } from "./PaneContext.ts";
import { messageOf, useCoarsePointer, useSession } from "./session.ts";

export interface BlockControls {
  readonly enabled: boolean;
  readonly prose: RefObject<HTMLDivElement | null>;
  readonly scope: DocReadingScope;
  readonly canEditBlock: boolean;
  /** The Doc as it was last read: only what stands in it can be quoted. */
  readonly saved: { readonly content: string; readonly blocks: readonly DocBlock[] };
  /** Nothing is written here that is not in it. */
  readonly allSaved: boolean;
  onEdit(point: EditPoint): void;
  onPrepare(): void;
}

interface Props extends BlockControls {
  readonly docRef: string;
  readonly content: string;
  readonly phone: boolean;
  readonly paused: boolean;
  readonly kept: DocCommentDraft | undefined;
  onComment(quote: string, start: number, range: Range): void;
  onTask(passage: DocPassage): void;
}

interface Target {
  readonly block: DocBlock;
  readonly element: HTMLElement;
  readonly point?: EditPoint | undefined;
}

function adjacentComposer(): HTMLTextAreaElement | undefined {
  const inputs = [...document.querySelectorAll<HTMLTextAreaElement>("textarea[data-quote-draft]")].filter((el) => el.getClientRects().length);
  return inputs.length === 1 ? inputs[0] : undefined;
}

/** Words selected to read them. Those selected in the editor keep no press elsewhere from moving the cursor. */
export function selectedToRead(): boolean {
  const live = window.getSelection();
  const at = live?.anchorNode;
  return live?.isCollapsed === false && (at instanceof Element ? at : at?.parentElement)?.closest(".cm-content") == null;
}

export function DocBlockActions(props: Props) {
  const { scope, enabled, prose, paused, docRef, canEditBlock, saved, allSaved } = props;
  const { drafts } = useSession();
  const inside = useContext(InsidePane);
  const coarse = useCoarsePointer();
  const touch = coarse || props.phone;
  const [target, setTarget] = useState<Target>();
  const latest = useRef(props);
  latest.current = props;
  const bar = useRef<HTMLDivElement>(null);
  const dismiss = () => setTarget(undefined);
  useEscapeLayer(!!target && touch, dismiss, "overlay");

  useEffect(() => {
    dismiss();
    const root = prose.current;
    if (!root) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let selected = false;
    const down = (event: PointerEvent) => {
      clearTimeout(timer);
      selected = root.querySelector(".doc-editor") === null && selectedToRead();
      if (event.target instanceof Node && !root.contains(event.target) && !bar.current?.contains(event.target)) dismiss();
    };
    const locate = (event: MouseEvent) => {
      const el = event.target;
      if (!(el instanceof HTMLElement) || el.closest(".doc-editor,[data-doc-covered],[data-doc-under]")) return;
      const host = el.closest<HTMLElement>("[data-doc-block]");
      const found = host && renderedBlock(host, scope);
      if (!found || !host) return;
      return { ...found, host };
    };
    const hover = (event: PointerEvent) => {
      if (touch || paused || event.buttons || !enabled) return;
      const editor = event.target instanceof Element && event.target.closest<HTMLElement>(".doc-editor");
      if (editor) {
        const block = latest.current.allSaved ? blockAt(scope.blocks, Number(editor.dataset.docStart)) : undefined;
        if (block && root.querySelectorAll("[data-doc-covered]").length === 1) {
          setTarget((prev) => prev?.element === editor && prev.block === block ? prev : { block, element: editor });
        }
        return;
      }
      const found = locate(event);
      if (found) {
        if (canEditBlock) latest.current.onPrepare();
        setTarget((prev) => prev?.element === found.element ? prev : found);
      }
    };
    const click = (event: MouseEvent) => {
      clearTimeout(timer);
      if (event.detail > 1 || event.button || event.metaKey || event.ctrlKey || event.altKey || event.defaultPrevented ||
          (!event.shiftKey && (selected || selectedToRead()))) return;
      if (!(event.target instanceof HTMLElement) || event.target.closest("a,button,input,textarea,select,summary,[data-task-view],[role=button]")) return;
      const found = locate(event);
      if (!found) return;
      const point = caretAt(found.host, scope, event.clientX, event.clientY);
      const editing = root.querySelector(".doc-editor") !== null;
      // While the text is edited a tap moves the cursor, as a click does: the strip would lie on the Save bar.
      if (touch && enabled && !editing) {
        latest.current.onPrepare();
        setTarget({ ...found, point });
        return;
      }
      if (!point || !canEditBlock) return;
      latest.current.onPrepare();
      const edit = () => {
        if (!found.element.isConnected || (!event.shiftKey && selectedToRead())) return;
        dismiss();
        latest.current.onEdit({ ...point, extend: event.shiftKey });
      };
      if (event.shiftKey || editing) edit();
      else timer = setTimeout(edit, 265);
    };
    const hide = () => {
      clearTimeout(timer);
      dismiss();
    };
    const leave = (event: PointerEvent) => {
      if (touch || !(event.target instanceof Node) || bar.current?.contains(event.target) || root.contains(event.target)) return;
      const box = root.getBoundingClientRect();
      if (event.clientX < box.left - 34 || event.clientX > box.right + 16 || event.clientY < box.top - 40 || event.clientY > box.bottom + 3) hide();
    };
    root.addEventListener("pointermove", hover);
    root.addEventListener("click", click);
    document.addEventListener("pointerdown", down, true);
    document.addEventListener("pointermove", leave);
    window.addEventListener("scroll", hide, true);
    window.addEventListener("resize", hide);
    return () => {
      clearTimeout(timer);
      root.removeEventListener("pointermove", hover);
      root.removeEventListener("click", click);
      document.removeEventListener("pointerdown", down, true);
      document.removeEventListener("pointermove", leave);
      window.removeEventListener("scroll", hide, true);
      window.removeEventListener("resize", hide);
    };
  }, [scope, enabled, touch, canEditBlock, prose, paused]);

  useLayoutEffect(() => {
    if (!target || paused || !enabled) return;
    const el = target.element;
    el.dataset.docActionTarget = "";
    return () => { delete el.dataset.docActionTarget; };
  }, [target, paused, enabled]);

  // It would come back at every save, beside the words being written.
  useEffect(() => {
    if (!allSaved) setTarget((now) => (now?.element.matches(".doc-editor") ? undefined : now));
  }, [allSaved]);

  const root = prose.current;
  if (!enabled || !target || paused || !root || !target.element.isConnected) return null;
  const { element } = target;
  // The page draws the block with the cursor as it was when the cursor came to it.
  const written = element.matches(".doc-editor");
  const content = written ? saved.content : props.content;
  const block = written ? blockAt(saved.blocks, Number(element.dataset.docStart)) : target.block;
  if (block === undefined || (written && !allSaved)) return null;
  const rect = element.getBoundingClientRect();
  const bounds = root.getBoundingClientRect();
  const frame = root.closest("article")!.getBoundingClientRect();
  const passage = {
    quote: content.slice(block.from, block.to),
    start: block.from,
    code: block.type === "code",
    header: block.header && content.slice(block.header.from, block.header.to),
  };
  const offer = docSelectionOffer(checkQuote(passage.quote, content, passage.start), props.kept);
  const dest = inside ? adjacentComposer() : undefined;

  const quote = () => {
    const source = quoteForMessage(docRef, content, block);
    if (dest) {
      const key = dest.dataset.quoteDraft;
      if (!key || adjacentComposer() !== dest || drafts.get(key).sending) {
        reportFailure("Could not add the quote", "Wait for the conversation to be ready.");
        return;
      }
      const begun = drafts.get(key).text;
      drafts.write(key, (begun ? begun + "\n\n" : "") + source, dest.dataset.quoteLabel);
      dest.focus({ preventScroll: true });
      requestAnimationFrame(() => {
        dest.setSelectionRange(dest.value.length, dest.value.length);
        dest.scrollTop = dest.scrollHeight;
      });
      return;
    }
    if (!navigator.clipboard?.writeText) return reportFailure("Could not copy quote", "Clipboard access is unavailable.");
    void navigator.clipboard.writeText(source).then(
      () => toasts.add({ title: "Copied quote with source", timeout: 2000 }),
      (error: unknown) => reportFailure("Could not copy quote", messageOf(error)),
    );
  };
  const actions = !saved.content.includes(passage.quote) ? [] : [
    { label: offer.kind === "move" ? "Move comment here" : "Comment", onSelect() {
      if (offer.kind === "invalid") return reportFailure("Could not quote this block", offer.reason);
      const range = document.createRange();
      range.selectNodeContents(element);
      props.onComment(offer.quote, block.from, range);
    } },
    { label: dest ? "Quote in chat" : "Copy quote", onSelect: quote },
    { label: "Task", onSelect: () => props.onTask(passage) },
  ];
  if (canEditBlock && !written) actions.push({ label: "Edit", onSelect: () => props.onEdit(target.point ?? { pos: block.from, top: rect.top }) });
  if (actions.length === 0) return null;
  const entries = actions.map((action) => ({ ...action, onSelect() {
    dismiss();
    if (element.isConnected) action.onSelect();
  } }));
  // The side contents occupy their own column. Use only the article's margin.
  const edge = element.tagName === "TR" ? rect.right : bounds.right;
  const beside = frame.right - edge >= (offer.kind === "move" ? 376 : 300);
  const top = beside
    ? Math.max(frame.top, Math.min(rect.top, frame.bottom - 34))
    : rect.top - 32 >= frame.top ? rect.top - 32 : Math.min(rect.bottom, frame.bottom - 40);
  const style = touch ? { bottom: "calc(4rem + var(--safe-bottom))", left: "50%", transform: "translateX(-50%)" }
    : beside ? { left: edge + 6, top }
    : { right: Math.max(4, window.innerWidth - Math.min(bounds.right + 80, frame.right - 10)), top };

  return createPortal(
    <div ref={bar} role="group" aria-label="Block actions" data-block-actions className={`fixed z-30 flex w-max max-w-[calc(100vw-1rem)] flex-wrap items-center p-0.5 ${SURFACE}`} style={style}>
      {entries.map((entry) => (
        <button type="button" key={entry.label} aria-label={entry.label === "Edit" ? "Edit block" : undefined} className={touch ? `${QUIET_BUTTON} min-h-11` : QUIET_BUTTON} onMouseDown={(event) => event.preventDefault()} onClick={entry.onSelect}>
          {entry.label}
        </button>
      ))}
    </div>, document.body,
  );
}
