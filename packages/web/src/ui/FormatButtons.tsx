import { QUIET_BUTTON } from "@pier/design/bits";

import type { Format } from "@pier/editor/liveWrite";
import { isApplePlatform } from "../keyboard.ts";

const BUTTONS: readonly { readonly what: Format; readonly label: string; readonly key?: string; readonly face: string; readonly style: string }[] = [
  { what: "bold", label: "Bold", key: "B", face: "B", style: "font-bold" },
  { what: "italic", label: "Italic", key: "I", face: "I", style: "italic font-serif" },
  { what: "code", label: "Code", key: "E", face: "</>", style: "font-mono text-[11px]" },
  { what: "link", label: "Link", face: "Link", style: "underline underline-offset-2" },
  { what: "heading", label: "Heading", face: "H", style: "font-semibold" },
];
const held = isApplePlatform(navigator) ? "⌘" : "Ctrl+";

/** What the words selected in a Doc can be made: beside Comment and Task while reading, alone in the text being written. */
export function FormatButtons({ onFormat }: { onFormat(what: Format): void }) {
  const at = selectedIn();
  if (at === "code") return null;
  return (
    <span role="group" aria-label="Format" className="-ml-1.5 flex items-center border-hairline [&:not(:last-child)]:border-r [&:not(:last-child)]:pr-1">
      {BUTTONS.filter(({ what }) => at !== "cell" || what !== "heading").map(({ what, label, key, face, style }) => (
        <button key={what} type="button" aria-label={label} title={key === undefined ? label : `${label} (${held}${key})`} className={QUIET_BUTTON} onMouseDown={(event) => event.preventDefault()} onClick={() => onFormat(what)}>
          <span className={style}>{face}</span>
        </button>
      ))}
    </span>
  );
}

/** Code takes no marks, and a cell cannot become a heading. */
function selectedIn(): "code" | "cell" | undefined {
  const node = window.getSelection()?.anchorNode;
  const element = node instanceof Element ? node : node?.parentElement;
  if (element?.closest("pre,.live-pre")) return "code";
  return element?.closest("td,th,.live-cell") ? "cell" : undefined;
}
