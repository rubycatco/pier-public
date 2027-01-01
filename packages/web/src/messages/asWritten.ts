/**
 * What an approval asks, shown as it was written. Markdown leaves words out: a link's title, a definition nobody uses,
 * a table's cells past its header, what stands after a block of code's fence, a comment in a diagram. The decision's
 * record keeps every one of them, so an approval is not parsed as Markdown: each word of it is on the page, marks
 * included, and what is approved is what was seen.
 *
 * Only three things are drawn, and none hides what it stands for. An address is a link that says where it goes, an
 * attached picture shows with its name, and a character without a shape of its own is written out (`[U+200B]`).
 * References (`T-5`) become links afterwards, as in any text (`pierRefs`).
 */

import { linkNamedPullRequests } from "../tasks/waitingPrompt.ts";
import { SEPARATOR } from "./autolinkEnd.ts";
import { attachmentFilename, isAttachmentPath } from "./imagePreview.ts";
import type { MdastNode } from "./pierRefs.ts";
import { showUnseen } from "./unseen.ts";

const GITHUB_ITEM = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/(?:pull|issues)\/([1-9]\d*)$/;
/**
 * `[label](address)`, or a picture, with nothing else between the parentheses; or an address by itself. A bracket in the
 * label has a backslash before it, as the server writes a file's name, or is that of a character written out (`[U+200B]`).
 */
const ADDRESS = /(!?)\[((?:\\[^\n]|\[U\+[0-9A-F]+\]|[^[\]\\\n])*)\]\(((?:https?:\/\/|\/api\/attachments\/)[^\s()<>]+)\)|https?:\/\/[^\s<>"`[\]{}|\\^]+/g;

/** Where a bare address ends: before Chinese punctuation, the end of its sentence, and a parenthesis opened before it. */
function bareAddress(found: string): string {
  const cut = found.search(SEPARATOR);
  let address = cut === -1 ? found : found.slice(0, cut);
  for (;;) {
    const open = address.split("(").length;
    const trimmed = address.replace(/[?!.,:*_~;']+$/, "");
    const next = trimmed.endsWith(")") && address.split(")").length > open ? trimmed.slice(0, -1) : trimmed;
    if (next === address) return address;
    address = next;
  }
}

const words = (value: string): MdastNode => ({ type: "text", value });
const linkTo = (url: string, label: string): MdastNode => ({ type: "link", url, children: [words(label)] });

/** A link by its own address: a pull request or an issue on GitHub as `owner/repo#n`. */
function addressed(label: string | undefined, url: string): MdastNode[] {
  const item = GITHUB_ITEM.exec(url);
  const name = item ? `${item[1]}/${item[2]}#${item[3]}` : url;
  // What the label says besides the address stays before it, `PR #81` over #82 above all.
  const same = label === undefined || label.trim() === "" || label === name || label === url ||
    (item && [`PR #${item[3]}`, `#${item[3]}`, `${item[2]}#${item[3]}`].includes(label));
  return same ? [linkTo(url, name)] : [words(`${label} (`), linkTo(url, name), words(")")];
}

/** Spaces that Markdown would close up: those that begin a line, and more than one together. */
const keepSpaces = (line: string): string => line.replaceAll("\t", "    ").replace(/^ +| {2,}/g, (run) => "\u00a0".repeat(run.length));

/** An attached file by the name it was given, and by the one in its address where that is another. */
function attachmentName(label: string, path: string): string {
  const file = keepSpaces(showUnseen(attachmentFilename(path, "")));
  return label.trim() === "" ? file || path : file === "" || file === label ? label : `${label} (${file})`;
}

function lineOf(source: string, media: boolean): { readonly nodes: MdastNode[]; readonly pictures: MdastNode[] } {
  const line = keepSpaces(source);
  const nodes: MdastNode[] = [];
  const pictures: MdastNode[] = [];
  let from = 0;
  for (const found of line.matchAll(ADDRESS)) {
    const [whole, mark, label, target] = found;
    const url = target ?? bareAddress(whole);
    if (!isAttachmentPath(url) && !/^https?:\/\/[^/]/.test(url)) continue;
    if (found.index > from) nodes.push(words(line.slice(from, found.index)));
    from = found.index + (target === undefined ? url.length : whole.length);
    if (!isAttachmentPath(url)) {
      nodes.push(...addressed(label, url));
      continue;
    }
    const name = attachmentName((label ?? "").replace(/\\([\\[\]])/g, "$1"), url);
    if (mark === "!" && media) {
      nodes.push(words(name));
      pictures.push({ type: "image", url, alt: name });
    } else nodes.push(linkTo(url, name));
  }
  if (from < line.length) nodes.push(words(line.slice(from)));
  return { nodes, pictures };
}

const joined = (lines: readonly MdastNode[][]): MdastNode[] => lines.flatMap((nodes, at) => (at === 0 ? nodes : [{ type: "break" }, ...nodes]));

/** Whether a line has pictures and no words besides their names. */
const onlyPictures = ({ nodes, pictures }: ReturnType<typeof lineOf>): boolean =>
  pictures.length > 0 && nodes.filter((node) => node.type !== "text" || node.value?.trim()).length === pictures.length;

/**
 * The paragraphs of a request, line by line, each with the pictures it names under it. Lines of pictures alone stand
 * apart, not as a paragraph: their names are not what is asked, which the opening words and the red dot go by (`requestLead`).
 */
function writtenBlocks(source: string, { media }: { readonly media: boolean }): MdastNode[] {
  const parts: { readonly named: boolean; readonly lines: ReturnType<typeof lineOf>[] }[] = [];
  let begins = true;
  for (const each of linkNamedPullRequests(showUnseen(source)).split("\n")) {
    if (each.trim() === "") {
      begins = true;
      continue;
    }
    const line = lineOf(each, media);
    const named = onlyPictures(line);
    if (begins || parts.at(-1)!.named !== named) parts.push({ named, lines: [line] });
    else parts.at(-1)!.lines.push(line);
    begins = false;
  }
  return parts.flatMap(({ named, lines }) => {
    const pictures = lines.flatMap((line) => line.pictures);
    const children = joined(lines.map((line) => line.nodes));
    return [
      named ? { type: "pictureNames", data: { hName: "div" }, children } : { type: "paragraph", children },
      ...(pictures.length > 0 ? [{ type: "paragraph", children: joined(pictures.map((picture) => [picture])) }] : []),
    ];
  });
}

/**
 * A remark plugin, ahead of every other, that makes the page's tree of `text` itself: Markdown is given nothing to parse.
 * `media`: pictures show here, and are not links to open.
 */
export function writtenText({ text, media }: { readonly text: string; readonly media: boolean }) {
  return (tree: MdastNode): void => {
    tree.children = writtenBlocks(text, { media });
  };
}
