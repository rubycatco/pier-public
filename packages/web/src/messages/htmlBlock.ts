/**
 * HTML blocks in a Doc (T-692): a fenced block marked `html`, in the body of a
 * Doc read in the app, is shown as the page it describes instead of as code
 * (which blocks: `richBlock.ts`).
 * Anyone may have written it, so it is shown in a frame that is none of this
 * page and can do nothing but be looked at (docs/DESIGN.md §6):
 *
 * - `sandbox=""`: nothing in it runs, not `<script>`, not `onclick`, not a
 *   `javascript:` link; its origin is opaque, so it has no cookie, no storage
 *   and no way to the page around it; it opens no window, sends no form and
 *   moves no other page.
 * - The frame's document starts with a policy of its own, written by the app
 *   before anything of the writer's: no address may be loaded from it, so a
 *   picture, a style sheet, a font or a frame from anywhere, this server
 *   included, is not asked for. Only `<style>`, inline styles and `data:`
 *   pictures are let through. (The page's own policy applies there too, but it
 *   lets this server's addresses through.)
 * - Nothing in it leads anywhere: links lose their address, and what only
 *   loads or leads elsewhere is left out. The page's policy lets the frame be
 *   moved to an address of this server, and a link written relative to a
 *   frame's document resolves against this page.
 *
 * The writer's HTML is taken apart in the document of an inert `<template>`'s
 * contents, which loads nothing, and the result is written into the frame's
 * document as text, after the app's own head.
 */

/** What the frame may load: nothing by address, styles written in it, and pictures written into it as `data:`. */
export const HTML_FRAME_POLICY = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'";

/**
 * How the frame looks before the writer's styles: as plain prose in the
 * reader's light or dark, in the reader's own fonts (a frame loads none).
 */
const FRAME_STYLE = `:root { color-scheme: light dark; }
body { margin: 12px; font: 14px/1.5 system-ui, -apple-system, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif; overflow-wrap: anywhere; }`;

/** The writer's page, made inert (`inertHtml`): its `<html>` start tag, what is in its head, and its `<body>` element. */
export interface InertPage {
  readonly start: string;
  readonly head: string;
  readonly body: string;
}

/** The frame's document: the app's own head first, then the writer's page, already made inert. */
export function htmlFrameDocument({ start, head, body }: InertPage): string {
  return `<!doctype html>${start}<head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${HTML_FRAME_POLICY}"><meta http-equiv="x-dns-prefetch-control" content="off"><meta name="referrer" content="no-referrer"><style>${FRAME_STYLE}</style>${head}</head>${body}</html>`;
}

/** Elements that only load or lead elsewhere, or speak for the document: none of them can do anything in the frame. */
const LEFT_OUT = new Set(["base", "meta", "link", "script", "noscript", "iframe", "frame", "frameset", "object", "embed", "portal", "fencedframe"]);
const SVG = "http://www.w3.org/2000/svg";
const MATHML = "http://www.w3.org/1998/Math/MathML";

/** Takes from a fragment what could load or lead anywhere; says whether it found any. */
function makeInert(root: Element): boolean {
  let changed = false;
  for (const element of Array.from(root.querySelectorAll("*"))) {
    const name = element.localName;
    if (LEFT_OUT.has(name)) {
      element.remove();
      changed = true;
      continue;
    }
    if (element.namespaceURI === SVG && name === "a") {
      // A link in a drawing becomes a group: its content stays, and no animation can give it an address back.
      const group = element.ownerDocument.createElementNS(SVG, "g");
      for (const attribute of Array.from(element.attributes)) {
        if (attribute.localName !== "href" && attribute.localName !== "target") group.setAttributeNS(attribute.namespaceURI, attribute.name, attribute.value);
      }
      group.append(...Array.from(element.childNodes));
      element.replaceWith(group);
      changed = true;
      continue;
    }
    // A drawing's own references (`<use href="#shape">`, `fill="url(#g)"`) stay: they lead nowhere.
    const leads = name === "a" || name === "area" || element.namespaceURI === MATHML;
    if (!leads) continue;
    for (const attribute of Array.from(element.attributes)) {
      if (attribute.localName === "href" || attribute.localName === "ping" || attribute.localName === "target") {
        element.removeAttributeNode(attribute);
        changed = true;
      }
    }
  }
  return changed;
}

/** At most this many rounds of reading back what was written: HTML that reads differently each time is not shown. */
const ROUNDS = 4;

/**
 * The writer's page read as a whole document, in the inert document of a
 * `<template>`'s contents: parsed as the contents of an `<html>` element, it
 * keeps its head and its `<body>` with the body's attributes (a page styled as
 * `<body class="panel">`); the `<html>` start tag's own attributes are read
 * from it on their own.
 */
function readPage(source: string, document: Document): Element {
  const inert = document.createElement("template").content.ownerDocument;
  const page = inert.createElement("html");
  page.innerHTML = source;
  const start = /<html(\s[^>]*)>/i.exec(source);
  if (start !== null) {
    const holder = inert.createElement("template");
    holder.innerHTML = `<div${start[1]}></div>`;
    for (const attribute of Array.from(holder.content.firstElementChild?.attributes ?? [])) page.setAttribute(attribute.name, attribute.value);
  }
  return page;
}

/** The page as text: the frame's document is written from these parts (`htmlFrameDocument`). */
function writePage(page: Element): InertPage {
  const start = (page.cloneNode(false) as Element).outerHTML.replace(/<\/html>$/, "");
  const head = page.querySelector(":scope > head")?.innerHTML ?? "";
  const body = page.querySelector(":scope > body")?.outerHTML ?? "<body></body>";
  return { start, head, body };
}

const joined = ({ start, head, body }: InertPage): string => `${start}<head>${head}</head>${body}</html>`;

/**
 * The writer's page with nothing in it that loads or leads anywhere, in the
 * parts the frame's document is written from; undefined when it does not
 * settle (HTML that reads back as something else each time it is written
 * out), which is shown as code. It is read back until it reads the same, so
 * what the frame parses is what was checked.
 */
export function inertHtml(source: string, document: Document): InertPage | undefined {
  let html = source;
  for (let round = 0; round < ROUNDS; round += 1) {
    const page = readPage(html, document);
    const changed = makeInert(page);
    const written = writePage(page);
    if (!changed && joined(written) === html) return written;
    html = joined(written);
  }
  return undefined;
}
