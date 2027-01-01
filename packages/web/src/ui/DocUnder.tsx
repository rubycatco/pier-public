/**
 * What the reader has open under a line of a Doc (T-1724), one thing to a line. `useDocUnder` keeps it, `Under` is the
 * place below a paragraph, a heading, a list item or a table row, and the panel itself is drawn beside the text and
 * moved into that place. So the text may be drawn again, with a line added above, and what is written in the panel, its
 * cursor and its focus stay. It is no part of the Doc: nothing in it is quoted, commented on or edited as the text.
 */

import { createContext, useCallback, useContext, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";

import { blockAt } from "@pier/editor/docBlocks";
import { DocUnderContext, findLine, sameItem, type DocUnderControls, type UnderGuard, type UnderItem, type UnderLine } from "../docs/docUnder.ts";
import type { DocReadingScope } from "../docs/toc.ts";
import { DocReadingContext } from "../messages/Markdown.tsx";
import { createLazyComponent, LazySlot } from "./LazySlot.tsx";
import { showItself } from "./pageScroll.ts";
import { useRequestsGuard } from "./requestGuard.ts";

const UnderSection = createLazyComponent(async () => (await import("./UnderSection.tsx")).UnderSection);
const UnderTask = createLazyComponent(async () => (await import("./UnderTask.tsx")).UnderTask);

interface Opened {
  readonly line: UnderLine;
  /** The text `line` was found in. */
  readonly content: string;
  readonly item: UnderItem;
  /** What the panel is drawn in, wherever its line is. */
  readonly host: HTMLElement;
  readonly guard: UnderGuard;
  readonly key: number;
}

let lastKey = 0;

/** The panel for the block that starts at an offset of the text. */
const PanelsContext = createContext<ReadonlyMap<number, HTMLElement>>(new Map());

/** The line of the text that `element` is in: a table's row, a list item without the list under it, or its block. */
function lineOf(element: Element, scope: DocReadingScope, content: string): UnderLine | undefined {
  const host = element.closest<HTMLElement>("[data-doc-block]");
  const leaf = scope.blockById(host?.dataset.docBlock);
  if (host === null || leaf === undefined) return undefined;
  const row = host.matches("td, th") ? blockAt(scope.blocks, leaf.start) : undefined;
  const start = row?.from ?? leaf.start;
  const below = scope.blockById(host.querySelector<HTMLElement>(":scope > :is(ul, ol) > [data-doc-block]")?.dataset.docBlock);
  return { start, source: content.slice(start, below?.start ?? row?.to ?? leaf.end).trimEnd() };
}

/** The line a panel stands under, as the text on the page has it. */
function lineAbove(panel: HTMLElement, scope: DocReadingScope, content: string): UnderLine | undefined {
  const place = panel.closest<HTMLElement>("[data-doc-under]");
  const id = place?.dataset.docUnder;
  const block = id
    ? place!.closest(`[data-doc-block="${id}"]`) ?? place!.previousElementSibling
    : place?.closest("tr")?.previousElementSibling?.previousElementSibling?.querySelector("[data-doc-block]");
  return block ? lineOf(block, scope, content) : undefined;
}

/** `page` is what the text and all that stands above it are in. */
export function useDocUnder(content: string, scope: DocReadingScope, page: RefObject<HTMLElement | null>) {
  const [opened, setOpened] = useState<readonly Opened[]>([]);
  const latest = useRef({ content, scope });
  latest.current = { content, scope };

  const now = useMemo(
    () => opened.flatMap((each) => {
      const line = findLine(each.line, each.content, content);
      return line === undefined ? [] : [{ ...each, line }];
    }),
    [opened, content],
  );
  const shown = useRef(now);
  shown.current = now;
  const close = useCallback(({ host, guard }: Opened) => {
    const gone = () => setOpened((all) => all.filter((each) => each.host !== host));
    if (guard.current?.(gone) !== true) gone();
  }, []);

  // Where a line is gone, stands twice or says more than it did, its panel closes for good: it does not come back with
  // a later version. Found again is only its text, which may be the beginning of another line now: `D-2 §1` of `D-2 §10`.
  useLayoutEffect(() => {
    const same = new Set(now.flatMap(({ host, line }) => {
      const above = lineAbove(host, latest.current.scope, latest.current.content);
      return above?.start === line.start && above.source === line.source ? [host] : [];
    }));
    if (opened.some((each) => !same.has(each.host))) setOpened((all) => all.filter((each) => same.has(each.host)));
  }, [opened, now]);

  const controls = useMemo<DocUnderControls>(() => {
    const at = (element: Element | null) => {
      const line = element === null ? undefined : lineOf(element, latest.current.scope, latest.current.content);
      return { line, here: line === undefined ? undefined : shown.current.find((each) => each.line.start === line.start) };
    };
    return {
      toggle(element, item) {
        const { line, here } = at(element);
        if (line === undefined) return;
        const text = latest.current.content;
        const change = () => setOpened((all) => [
          ...all.filter((each) => each.host !== here?.host),
          ...(here !== undefined && sameItem(here.item, item) ? [] : [{ line, content: text, item, host: createHost(), guard: { current: undefined }, key: ++lastKey }]),
        ]);
        if (here?.guard.current?.(change) !== true) change();
      },
      isOpen(element, item) {
        const { here } = at(element);
        return here !== undefined && sameItem(here.item, item);
      },
    };
  }, []);

  const panels = useMemo(() => new Map(now.map((each) => [each.line.start, each.host])), [now]);
  const panel = (each: Opened): ReactNode => createPortal(
    <LazySlot resetKey={String(each.key)} fallback={null}>
      {each.item.kind === "task" ? <UnderTask {...each.item} onClose={() => close(each)} />
        : <UnderSection {...each.item} guard={each.guard} onClose={() => close(each)} />}
    </LazySlot>,
    each.host,
    String(each.key),
  );
  // Around all of them and the text: it stays when one closes, and the next one moves up to where the finger is.
  const taps = useRequestsGuard(page, { everyTap: true });
  return { controls, panels, open: now, panel, taps };
}

/** Around the Doc's rendered text: its references can open under their lines, and the lines have the places for it. */
export function DocUnderPlaces({ under, children }: { readonly under: ReturnType<typeof useDocUnder>; readonly children: ReactNode }) {
  return (
    <DocUnderContext value={under.controls}>
      <PanelsContext value={under.panels}>{children}</PanelsContext>
    </DocUnderContext>
  );
}

/** What has the focus in each panel. Taking a line off the page to draw it again would drop it without a word. */
const focused = new WeakMap<HTMLElement, HTMLElement>();

/** A new place for a panel, which keeps its focus wherever that place is. */
function createHost(): HTMLElement {
  const host = document.createElement("div");
  host.addEventListener("focusin", (event) => {
    if (event.target instanceof HTMLElement) focused.set(host, event.target);
  });
  host.addEventListener("focusout", () => queueMicrotask(() => {
    if (host.isConnected && !host.contains(document.activeElement)) focused.delete(host);
  }));
  return host;
}

function restoreFocus(host: HTMLElement): void {
  const element = focused.get(host);
  // The reader may have gone on to something else meanwhile.
  if (element === undefined || (document.activeElement !== null && document.activeElement !== document.body)) return;
  const caret = element instanceof HTMLTextAreaElement ? [element.selectionStart, element.selectionEnd] as const : undefined;
  element.focus({ preventScroll: true });
  if (caret !== undefined) (element as HTMLTextAreaElement).setSelectionRange(...caret);
}

/**
 * The place below one block of the text, empty until something is open under it. A table's row takes a row of its own,
 * as wide as what is seen of the table and not as the table, which may scroll.
 */
export function Under({ node, cells }: {
  readonly node: object | undefined;
  /** How many cells the row has, when it is one. */
  readonly cells?: number | undefined;
}) {
  const block = useContext(DocReadingContext)?.scope.blockFor(node);
  const start = (node as { readonly position?: { readonly start: { readonly offset?: number } } } | undefined)?.position?.start.offset;
  const host = useContext(PanelsContext).get(start ?? -1);
  const place = useRef<HTMLDivElement>(null);
  const row = cells !== undefined;
  useLayoutEffect(() => {
    const box = place.current;
    if (host === undefined || box === null) return;
    const first = !host.hasChildNodes();
    box.append(host);
    restoreFocus(host);
    if (first) requestAnimationFrame(() => host.isConnected && showItself(host));
    const table = row ? box.closest("table") : null;
    const measure = () => {
      if (table === null) return;
      // Its margin takes its width back, so the columns stay as they were.
      box.style.width = `${table.clientWidth}px`;
      box.style.marginRight = `-${table.clientWidth}px`;
    };
    measure();
    const observer = new ResizeObserver(measure);
    if (table !== null) observer.observe(table);
    return () => observer.disconnect();
  }, [host, row]);
  if (host === undefined) return null;
  const box = <div ref={place} data-doc-under={row ? "" : block?.blockId} className={`scroll-my-3 print:hidden ${row ? "sticky left-0" : "my-2"}`} />;
  if (!row) return box;
  return (
    <>
      {/* The rows below keep their fill: every other one has it. */}
      <tr hidden />
      <tr className="print:hidden">
        <td colSpan={cells} className="bg-paper! p-0! dark:bg-ink-900!">{box}</td>
      </tr>
    </>
  );
}
