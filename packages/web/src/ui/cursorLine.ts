/** A line of a text field, in the field's own scrolled content, and what of that content is in sight. */
export interface LineInField {
  readonly top: number;
  readonly bottom: number;
  readonly scrollTop: number;
  readonly clientHeight: number;
}

/** How far the field scrolls so that the whole line is in sight: no further than it takes, and not at all if it is. */
export function scrollForLine({ top, bottom, scrollTop, clientHeight }: LineInField): number {
  if (top < scrollTop) return top;
  return Math.max(scrollTop, bottom - clientHeight);
}

/** What decides where the lines of a text field break and how tall they are. */
const LAID_OUT_BY = ["font", "fontKerning", "letterSpacing", "lineHeight", "padding", "tabSize", "textIndent", "wordBreak", "wordSpacing"] as const;

/** Where the cursor's line is. A browser does not tell for a text field, so a copy of its text is laid out the same way. */
function cursorLine(field: HTMLTextAreaElement): { readonly top: number; readonly bottom: number } {
  const style = getComputedStyle(field);
  const copy = document.createElement("div");
  for (const name of LAID_OUT_BY) copy.style[name] = style[name];
  Object.assign(copy.style, {
    position: "absolute", top: "0", left: "0", visibility: "hidden", boxSizing: "border-box", width: `${field.clientWidth}px`, whiteSpace: "pre-wrap", overflowWrap: "break-word",
  });
  const cursor = field.selectionDirection === "backward" ? field.selectionStart : field.selectionEnd;
  // The letter after the cursor, since a cursor where a long line breaks is drawn at the start of the next one.
  const mark = document.createElement("span");
  mark.textContent = /^[^\n]/u.exec(field.value.slice(cursor))?.[0] ?? "";
  // The zero-width space gives the empty line after a last line break its height.
  copy.append(field.value.slice(0, cursor), mark, `${field.value.slice(cursor + mark.textContent.length)}\u200b`);
  document.body.append(copy);
  const middle = mark.offsetTop + mark.offsetHeight / 2;
  copy.remove();
  const half = Number.parseFloat(style.lineHeight) / 2;
  return { top: middle - half - Number.parseFloat(style.paddingTop), bottom: middle + half + Number.parseFloat(style.paddingBottom) };
}

/** Keeps the line being written in sight in a text field that got lower, which a browser does only at the next letter. */
export function keepCursorLineInSight(field: HTMLTextAreaElement): void {
  if (document.activeElement !== field || field.scrollHeight <= field.clientHeight) return;
  const { scrollTop, clientHeight } = field;
  field.scrollTop = scrollForLine({ ...cursorLine(field), scrollTop, clientHeight });
}
