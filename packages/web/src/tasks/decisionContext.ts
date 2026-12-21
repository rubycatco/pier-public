/**
 * What a request cites (T-691): the "All context" view of an approval or a question opens each message, Task, Doc
 * section and pull request its text names, in the order it names them, so the person deciding reads them there
 * instead of opening each number in turn.
 *
 * The text is read as written, code spans included: agents often write `T-688:4` in backticks, and the reader
 * still means that message. Each thing is listed once, the first time it is named; the Task the request is on is
 * left out (the view is about it), but its messages are not.
 */

import { messageSize, refsInText, summarizeThreadTopic, type PierRef } from "@pier/shared/protocol";

import { landDocSection, sectionLandingNote } from "../docs/sectionLanding.ts";
import { extractDocOutline } from "../docs/toc.ts";
import type { PreviewMessage } from "../messages/refPreview.ts";

export type CitedItem =
  /** One message: `T-42:5`, `D-12:3`, `#general:12`, `#general:12:3`, `dm:a+b:7`. `in` is its Task or Doc. */
  | { readonly kind: "message"; readonly key: string; readonly label: string; readonly message: PreviewMessage; readonly in?: string | undefined }
  | { readonly kind: "task"; readonly key: string; readonly label: string; readonly ref: string }
  | { readonly kind: "doc"; readonly key: string; readonly label: string; readonly ref: string; readonly section?: string | undefined; readonly heading?: string | undefined }
  | { readonly kind: "pr"; readonly key: string; readonly label: string; readonly url: string; readonly pr: string };

/** At most this many are opened: a request that names more is a list, and the rest stay one click away in it. */
export const CITED_LIMIT = 12;

/** `§k` and an optional 「heading」 right after `D-n`, as the page reads a Doc section reference. */
const DOC_SECTION_TAIL = /^[ \t]*(§[1-9]\d{0,5})(?!\w|\.\d)(?:[ \t]*(?:「([^」\n]{1,120})」|“([^”\n]{1,120})”))?/;
const PR_URL = /https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/([1-9]\d{0,9})(?![\d/])/g;

function messageOf(ref: PierRef, viewer: string | undefined): { message: PreviewMessage; in?: string } | undefined {
  switch (ref.kind) {
    case "task":
    case "doc": {
      if (ref.seq === undefined) return undefined;
      const own = `${ref.kind === "task" ? "T" : "D"}-${ref.number}`;
      return { message: { target: own, seq: ref.seq, reply: false }, in: own };
    }
    case "channel":
      if (ref.seq === undefined) return undefined;
      return ref.reply === undefined
        ? { message: { target: `#${ref.name}`, seq: ref.seq, reply: false } }
        : { message: { target: `#${ref.name}:${ref.seq}`, seq: ref.reply, reply: true } };
    case "dm": {
      const me = viewer?.trim().toLowerCase();
      const other = me === ref.first ? ref.second : me === ref.second ? ref.first : undefined;
      if (other === undefined) return undefined;
      return ref.reply === undefined
        ? { message: { target: `@${other}`, seq: ref.seq, reply: false } }
        : { message: { target: `@${other}:${ref.seq}`, seq: ref.reply, reply: true } };
    }
  }
}

/**
 * The messages, Tasks, Doc sections and pull requests `text` names, in order, each once, at most `CITED_LIMIT`.
 * `own` is the Task the request is on (`T-42`); `viewer` resolves `dm:` references, which name nothing for anyone
 * else.
 */
export function citedItems(text: string, own: string, viewer: string | undefined): CitedItem[] {
  const found: { index: number; item: CitedItem }[] = [];
  const ownRef = own.toUpperCase();
  for (const each of refsInText(text)) {
    const { ref } = each;
    if ((ref.kind === "task" || ref.kind === "doc") && ref.seq === undefined) {
      const name = `${ref.kind === "task" ? "T" : "D"}-${ref.number}`;
      if (name === ownRef) continue;
      if (ref.kind === "task") {
        found.push({ index: each.index, item: { kind: "task", key: name, label: name, ref: name } });
        continue;
      }
      const tail = DOC_SECTION_TAIL.exec(text.slice(each.index + each.text.length));
      const section = tail?.[1];
      const heading = tail?.[2] ?? tail?.[3];
      found.push({
        index: each.index,
        item: {
          kind: "doc",
          key: section === undefined ? name : `${name} ${section}`,
          label: section === undefined ? name : `${name} ${section}`,
          ref: name,
          ...(section === undefined ? {} : { section }),
          ...(heading === undefined ? {} : { heading }),
        },
      });
      continue;
    }
    const message = messageOf(ref, viewer);
    if (message === undefined) continue;
    found.push({
      index: each.index,
      item: { kind: "message", key: `${message.message.target}:${message.message.seq}`, label: each.text, ...message },
    });
  }
  for (const match of text.matchAll(PR_URL)) {
    const pr = `${match[1]}#${match[2]}`;
    found.push({ index: match.index, item: { kind: "pr", key: pr.toLowerCase(), label: `#${match[2]}`, url: match[0], pr } });
  }
  found.sort((a, b) => a.index - b.index);
  const seen = new Set<string>();
  const items: CitedItem[] = [];
  for (const { item } of found) {
    if (seen.has(item.key)) continue;
    seen.add(item.key);
    items.push(item);
    if (items.length === CITED_LIMIT) break;
  }
  return items;
}

/** A Doc heading, as `extractDocOutline` gives it: only what `sectionText` reads. */
interface Heading {
  readonly depth: number;
  readonly startOffset: number;
}

/** The text of the section under `heading`: from it to the next heading as high or higher, or the end. */
export function sectionText(content: string, headings: readonly Heading[], heading: Heading): string {
  const next = headings.find((each) => each.startOffset > heading.startOffset && each.depth <= heading.depth);
  return content.slice(heading.startOffset, next?.startOffset ?? content.length).trim();
}

/** Offer a preview above about three phone lines. Even a short image or embedded page can fill a screen. */
function docPreview(body: string): string | undefined {
  const { width, lines } = messageSize(body);
  const fence = body.search(/^ {0,3}(?:`{3,}|~{3,})/m);
  if (width <= 120 && lines <= 3 && fence === -1 && !body.includes("![")) return undefined;
  // Stop before a block so the preview never prints the source of a diagram or a mockup.
  const opening = fence === -1 ? body : body.slice(0, fence);
  return summarizeThreadTopic(opening.trimStart().slice(0, 1024), 180) ?? "";
}

/** Keep the original Markdown intact, including links or images in the heading. Only the card's extra title
 * and the plain text preview skip a matching opening H1. A lost section never falls back to the whole Doc. */
export function citedDocBody(content: string, title: string, section?: string, heading?: string) {
  const { headings } = extractDocOutline(content);
  const landing = landDocSection(headings, content, section, heading);
  const note = sectionLandingNote(landing);
  if (landing?.kind === "lost" || (section !== undefined && !landing)) return { note };
  const target = landing?.heading;
  const text = target ? sectionText(content, headings, target) : content;
  const first = target ?? headings[0];
  const repeatsTitle = first?.depth === 1 && (first.text === title.trim() || first.rawHeading === title.trim()) &&
    (target !== undefined || content.slice(0, first.startOffset).trim() === "");
  const body = repeatsTitle ? text.slice(first.endOffset - (target?.startOffset ?? 0)) : text;
  return { text, note, repeatsTitle, preview: docPreview(body) };
}

