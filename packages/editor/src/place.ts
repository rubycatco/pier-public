import { renderedBlock } from "./docBlocks.ts";
import type { LiveSpan } from "./liveDoc.ts";
import { linePrefix } from "./liveLine.ts";
import type { PassageScope } from "./passages.ts";
import { scrollTogether } from "./scrollTogether.ts";

/** The editor over one row of a table, with its cells as wide as the columns. In a table wider than the page it scrolls with it. */
function overRow(prose: HTMLElement, row: HTMLTableRowElement, start: number, host: HTMLElement) {
  row.dataset.docCovered = "";
  host.dataset.docStart = String(start);
  host.dataset.row = row.closest("thead") ? "head" : "body";
  host.dataset.heading = "";
  // The words keep the size they have in the cell.
  if (row.cells[0]) host.style.font = getComputedStyle(row.cells[0]).font;
  const table = row.closest("table")!;
  const position = () => {
    const [rect, page, seen] = [row, prose, table].map((el) => el.getBoundingClientRect()) as [DOMRect, DOMRect, DOMRect];
    const left = Math.max(rect.left, seen.left);
    host.style.top = `${rect.top - page.top}px`;
    host.style.left = `${left - page.left}px`;
    host.style.width = `${Math.min(rect.right, seen.right) - left}px`;
    host.style.setProperty("--row", `${rect.width}px`);
    [...row.cells].forEach((cell, index) => host.style.setProperty(`--cell-${index}`, `${cell.getBoundingClientRect().width}px`));
    row.style.height = `${host.getBoundingClientRect().height}px`;
  };
  position();
  let frame = 0;
  const observer = new ResizeObserver(() => {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(position);
  });
  observer.observe(prose);
  observer.observe(host);
  const apart = scrollTogether(table, host.querySelector<HTMLElement>(".cm-scroller")!);
  return () => {
    observer.disconnect();
    cancelAnimationFrame(frame);
    host.style.font = "";
    apart();
    delete row.dataset.docCovered;
    delete host.dataset.row;
    row.style.height = "";
  };
}

/** Put the same view into the exact space taken by the selected paragraph, list item or row. */
export function place(prose: HTMLElement, scope: PassageScope, span: LiveSpan["preview"], item: boolean, host: HTMLElement, onCover: ((element: HTMLElement) => void) | undefined) {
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
  // An empty item, heading or row has no words to be found by.
  if (covered.size === 0) {
    const empty = [...prose.querySelectorAll<HTMLElement>("[data-doc-from]")].findLast((el) => {
      const from = Number(el.dataset.docFrom);
      return from >= span.from && from <= span.to;
    });
    if (empty !== undefined) covered.add(empty);
  }
  // What is not an item stands apart from the list under it, as it will once the page is drawn again.
  if (covered.size === 0 && !item) while (next?.tagName === "LI" && next === next.parentElement?.firstElementChild) next = next.parentElement;
  const first = [...covered][0] ?? next;
  // A row stays in its table, unseen, or the columns would shift under the writer.
  if (covered.size === 1 && first instanceof HTMLTableRowElement) return overRow(prose, first, span.from + span.text.slice(span.from).search(/\S/), host);
  const row = first instanceof HTMLTableRowElement;
  // A heading's place is a heading, so that it stands as far from what is around it.
  const heading = [...covered][0]?.matches("h1,h2,h3,h4,h5,h6") ? first?.tagName : undefined;
  const mount = document.createElement(row ? "tr" : first?.tagName === "LI" ? "li" : heading ?? "div");
  mount.dataset.docSource = "";
  // A to-do stands elsewhere in its list than a plain item.
  if (item && linePrefix(/^.*/.exec(span.text.slice(span.from))![0])?.kind === "todo") mount.className = "task-list-item";
  // A heading is as high as what stands beside it, and the note a Doc opens with has a ground of its own.
  host.style.minHeight = heading === undefined ? "" : `${first!.getBoundingClientRect().height}px`;
  host.toggleAttribute("data-lead", first !== undefined && covered.has(first) && first.matches(".markdown > blockquote:first-child, .markdown > h1:first-child + blockquote"));
  const between = mount.tagName === "LI" && !item && covered.size === 0;
  if (between) mount.style.marginBlock = ".75rem";
  if (row) {
    const cell = document.createElement("td");
    cell.colSpan = first.cells.length;
    mount.append(cell);
  } else if (heading !== undefined) mount.dataset.heading = heading;
  for (const element of covered) element.dataset.docCovered = "";
  for (const el of covered) onCover?.(el);
  // The last block stands with the others too, as far from the one before it as it will once it is drawn.
  const others = prose.querySelector(".markdown");
  if (first) first.before(mount);
  else if (others?.hasChildNodes()) others.append(mount);
  else host.before(mount);
  host.dataset.docStart = String(span.from);
  // Reparenting a focused contenteditable makes WebKit collapse its selection
  // at offset zero. Move the box, never the editor or its text nodes.
  const position = () => {
    const rect = mount.getBoundingClientRect();
    const page = prose.getBoundingClientRect();
    host.style.top = (rect.top - page.top) + "px";
    host.style.left = (between ? 0 : Math.max(rect.left, page.left) - page.left) + "px";
    host.style.width = (between ? page.width : Math.min(rect.width, page.width)) + "px";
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
    host.style.minHeight = "";
    host.removeAttribute("data-lead");
    for (const element of covered) delete element.dataset.docCovered;
    mount.remove();
  };
}
