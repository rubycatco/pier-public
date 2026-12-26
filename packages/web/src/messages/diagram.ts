/**
 * Diagrams in Markdown: a fenced block marked `mermaid` is drawn by Pele
 * instead of being shown as code. A diagram is written by whoever wrote the
 * message, so by anyone: a person, or an agent that has read the web. It is
 * drawn in a frame of its own that is none of this page (docs/DESIGN.md §6:
 * `sandbox="allow-scripts"`, no `allow-same-origin`): whatever a diagram
 * manages to do there, it has no cookie, no storage and no way to the page
 * around it. The frame tells the page two things, how tall the drawing is and
 * why there is none, and the page believes neither further than that.
 *
 * What is not about the page itself is here: which blocks are diagrams, what
 * Pele may do with one, the document the frame is given, and what to make of
 * what it says.
 */

import type { RenderOptions } from "pele";

/** Pele escapes a diagram's text and filters its styles itself; these keep it to shapes and words besides. */
export const DIAGRAM_OPTIONS = {
  // A node that is a link would take the reader wherever the writer chose.
  links: false,
  // A picture from elsewhere tells its host who is reading, as in the Markdown around the diagram.
  images: false,
  // A conversation shows many messages at once: each diagram is kept well below what Pele allows on its own.
  limit: 20_000,
  maxEdges: 1_000,
  outputLimit: 1_000_000,
} as const satisfies RenderOptions;

/** The part of a Markdown tree this reads: an element, its class names, and the text in it. */
export interface MarkdownNode {
  readonly type: string;
  readonly tagName?: string | undefined;
  readonly value?: string | undefined;
  readonly properties?: { readonly className?: unknown } | undefined;
  readonly children?: readonly MarkdownNode[] | undefined;
}

/** The source of a `pre` element that holds one fenced block marked with `language`, or undefined. */
export function blockSource(pre: MarkdownNode | undefined, language: string): string | undefined {
  const [code, ...others] = pre?.children ?? [];
  if (code === undefined || others.length > 0 || code.tagName !== "code") return undefined;
  const classes = code.properties?.className;
  if (!Array.isArray(classes) || !classes.includes(`language-${language}`)) return undefined;
  const source = (code.children ?? []).map((child) => child.value ?? "").join("");
  // An empty block is nothing to show, and nothing went wrong in it either.
  return source.trim() === "" ? undefined : source;
}

/** The source of the diagram a `pre` element holds (```mermaid), or undefined when it holds code to show as code. */
export function diagramSource(pre: MarkdownNode | undefined): string | undefined {
  return blockSource(pre, "mermaid");
}

export const NOT_LOADED = "The diagram could not be drawn: what draws it did not load. Reloading the page may help.";
const NOT_DRAWN = "The diagram could not be drawn.";

/**
 * How the frame looks. It is a document of its own, so it has none of the
 * page's styles: the inks are the ones of `@pier/design/tokens.css`, written out. Nor can it
 * load the page's fonts (a frame without an origin is refused them), so text is
 * measured and drawn in the reader's own.
 */
const FRAME_STYLE = `
:root { color-scheme: light; }
html, body { margin: 0; overflow: hidden; background: transparent; }
body { font: 16px system-ui, -apple-system, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif; }
#diagram {
  position: relative;
  --pele-bg: #fff;
  --pele-fg: oklch(21.6% 0.017 255);
  --pele-muted: oklch(55.4% 0.012 60);
  --pele-line: oklch(44.6% 0.012 255);
  --pele-surface: oklch(96.3% 0.006 84);
  --pele-surface-alt: oklch(91.9% 0.008 80);
  --pele-border: oklch(70.6% 0.012 70);
  --pele-accent: oklch(57.6% 0.195 35);
  --pele-error: oklch(49.6% 0.168 34);
  --pele-radius: 5px;
  --pele-font-mono: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
}
/* A diagram Pele had to narrow gets its buttons to zoom with, in a corner: room for all three. */
#diagram:has(> .pele-zoom) { min-height: 104px; }
:root.dark {
  color-scheme: dark;
  #diagram {
    --pele-bg: oklch(16.4% 0.016 255);
    --pele-fg: oklch(96.3% 0.006 84);
    --pele-muted: oklch(70.6% 0.012 70);
    --pele-line: oklch(70.6% 0.012 70);
    --pele-surface: oklch(27.6% 0.016 255);
    --pele-surface-alt: oklch(21.6% 0.017 255);
    --pele-border: oklch(44.6% 0.012 255);
    --pele-accent: oklch(71.6% 0.178 39);
    --pele-error: oklch(71.6% 0.178 39);
  }
}`;

/** What the frame's script is given to work on, as it reads it (`diagramFrame.js`). */
export interface FrameGiven {
  readonly source: string;
  readonly options: typeof DIAGRAM_OPTIONS;
}

/**
 * The document of a diagram's frame: the source as data, Pele, and the few
 * lines that have Pele draw it (`scripts`, in that order, by address: the
 * page's policy runs no script written into a document). The source cannot end
 * the block it is in, whatever is written in it.
 */
export function frameDocument(source: string, scripts: readonly string[], scheme: "light" | "dark" = "light"): string {
  const given: FrameGiven = { source, options: DIAGRAM_OPTIONS };
  // In JSON every `<` may be written \u003c: then no `</script>` and no `<!--` is left for the parser to find.
  const data = JSON.stringify(given).replaceAll("<", "\\u003c");
  const tags = scripts.map((address) => `<script src="${address.replaceAll("&", "&amp;").replaceAll('"', "&quot;")}"></script>`);
  // WebKit can keep using the system colors inside a sandboxed frame after the page switches.
  const root = scheme === "dark" ? '<html class="dark">' : "<html>";
  return `<!doctype html>${root}<meta charset="utf-8"><style>${FRAME_STYLE}</style><div id="diagram"></div><script type="application/json" id="given">${data}</script>${tags.join("")}`;
}

/** Taller than any diagram within the limits above; a frame that claims more is not given it. */
export const MAX_DIAGRAM_HEIGHT = 120_000;
const MAX_FAILURE_LENGTH = 2_000;

export type FrameSaid = { readonly started: true } | { readonly height: number } | { readonly failure: string };

/**
 * What a frame told the page, or undefined when it is nothing the page asks of
 * a frame. A frame says that its scripts have started; it is believed about
 * its height, within reason, and about why it drew nothing, as text of a
 * reasonable length (Pele's own message, which names the line).
 */
export function frameSaid(data: unknown): FrameSaid | undefined {
  if (typeof data !== "object" || data === null) return undefined;
  const { started, height, failure } = data as { readonly started?: unknown; readonly height?: unknown; readonly failure?: unknown };
  if (typeof failure === "string") {
    const why = failure.trim().slice(0, MAX_FAILURE_LENGTH);
    return { failure: why === "" ? NOT_DRAWN : why };
  }
  if (typeof height === "number" && Number.isFinite(height) && height >= 0) return { height: Math.min(Math.ceil(height), MAX_DIAGRAM_HEIGHT) };
  return started === true ? { started } : undefined;
}
