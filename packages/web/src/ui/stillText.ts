/**
 * Keeps what the reader sees where it is on screen when others' changes come into a Doc's text (T-1726). The browser
 * cannot do it alone: a paragraph added above gives each one below it the words of the one before.
 */

import { Component, type RefObject } from "react";

import { matchTexts } from "@pier/shared/protocol";

import { renderedBlock } from "../docs/docBlocks.ts";
import type { DocReadingScope } from "../docs/toc.ts";
import { scrollItself } from "./pageScroll.ts";
import { scrollerOf } from "./requestLayout.ts";

/** A Doc's text as it is drawn. */
interface DrawnText {
  readonly prose: RefObject<HTMLElement | null>;
  readonly scope: DocReadingScope;
  readonly content: string;
}

/** The blocks on screen, from the top, and how high each stands. */
export interface HeldBlocks {
  readonly texts: readonly string[];
  readonly tops: readonly { readonly index: number; readonly top: number }[];
}

const textsOf = ({ scope, content }: DrawnText): string[] => scope.blocks.map(({ from, to }) => content.slice(from, to));

/** The element of each block that has one now, in order. */
function* drawnBlocks({ prose, scope }: DrawnText): Generator<{ readonly index: number; readonly element: HTMLElement }> {
  const indexes = new Map(scope.blocks.map((block, index) => [block, index]));
  let last = -1;
  for (const leaf of prose.current?.querySelectorAll<HTMLElement>("[data-doc-block]") ?? []) {
    const found = renderedBlock(leaf, scope);
    const index = found && indexes.get(found.block);
    if (found === undefined || index === undefined || index <= last) continue;
    last = index;
    yield { index, element: found.element };
  }
}

/** What is on screen now; undefined at the very top, where what is new above should show. */
export function holdBlocks(text: DrawnText): HeldBlocks | undefined {
  const scroller = scrollerOf(text.prose.current);
  if (scroller === null || scroller.scrollTop <= 0) return undefined;
  const { top, bottom } = scroller.getBoundingClientRect();
  const tops: { index: number; top: number }[] = [];
  for (const { index, element } of drawnBlocks(text)) {
    const box = element.getBoundingClientRect();
    if (box.height === 0 || box.bottom <= top) continue;
    if (box.top >= bottom) break;
    tops.push({ index, top: box.top });
  }
  return { texts: textsOf(text), tops };
}

/** Scrolls so that the first of them still in the text stands where it stood. */
export function keepBlocks({ texts, tops }: HeldBlocks, text: DrawnText): void {
  const scroller = scrollerOf(text.prose.current);
  if (scroller === null) return;
  const now = matchTexts(texts, textsOf(text));
  const elements = new Map([...drawnBlocks(text)].map(({ index, element }) => [index, element]));
  for (const { index, top } of tops) {
    const element = elements.get(now[index] ?? -1);
    if (element === undefined || element.getClientRects().length === 0) continue;
    scrollItself(scroller, scroller.scrollTop + element.getBoundingClientRect().top - top);
    return;
  }
}

/**
 * Holds the text still while it is only read. A class, since only a class is told right before React changes the page
 * (`getSnapshotBeforeUpdate`). While someone writes, the editor does this: it knows where the cursor is.
 */
export class StillText extends Component<DrawnText & { readonly on: boolean }> {
  override getSnapshotBeforeUpdate(before: DrawnText & { readonly on: boolean }): HeldBlocks | undefined {
    return before.on && this.props.on && before.content !== this.props.content ? holdBlocks(before) : undefined;
  }

  override componentDidUpdate(_before: unknown, _state: unknown, held: HeldBlocks | undefined): void {
    if (held !== undefined) keepBlocks(held, this.props);
  }

  override render(): null {
    return null;
  }
}

/** Tells the editor right before React changes the page, when that places the block being written again. */
export class BeforePlaced extends Component<{ readonly scope: DocReadingScope; readonly tell: (scope: DocReadingScope) => void }> {
  override getSnapshotBeforeUpdate(before: { readonly scope: DocReadingScope }): null {
    if (before.scope !== this.props.scope) this.props.tell(before.scope);
    return null;
  }

  /** React wants one beside the other. The editor puts the text back itself, once the block is in its place. */
  override componentDidUpdate(): void {}

  override render(): null {
    return null;
  }
}
