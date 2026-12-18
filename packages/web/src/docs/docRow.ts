/**
 * Pure helpers for a row of the Docs list (`#/docs`): the parts of a Doc's line of status, and which of the
 * row's columns tell the reader something in the list as it is filtered.
 */

import type { DocDto } from "@pier/shared/protocol";

import type { DocFolderSelection } from "./docsIndex.ts";

/** One part of a line of status such as `状态：已定 / 结论：不拆`: its label with the colon (`状态：`), and the rest. */
export interface DocStatusLinePart {
  readonly label: string;
  readonly text: string;
}

/** A label is a short word or two that starts with a letter, then a full-width or plain colon. */
const PART_LABEL = /^\p{L}[\p{L}\p{N} ]{0,11}?\s*[：:]\s*/u;
const PART_SEPARATOR = " / ";

/**
 * Splits a line of status at ` / ` into its parts, each with the label it starts with (`""` when it has none), so the
 * row can set the labels apart from what they say. Joining every part's label and text with ` / ` gives the line back.
 */
export function docStatusLineParts(line: string): readonly DocStatusLinePart[] {
  return line.split(PART_SEPARATOR).map((part) => {
    const label = PART_LABEL.exec(part)?.[0] ?? "";
    return label.length === part.length ? { label: "", text: part } : { label, text: part.slice(label.length) };
  });
}

export const DOC_STATUS_LINE_SEPARATOR = PART_SEPARATOR;

export interface DocRowColumns {
  /** Some row's folder is not the one the list shows, so the folder column says something. */
  readonly folder: boolean;
  /** The list is not narrowed to one channel, so the channel column says something. */
  readonly home: boolean;
}

/** Which of the folder and channel columns the rows need: a column every row would leave empty or repeat is left out. */
export function docRowColumns(
  docs: readonly Pick<DocDto, "folder">[],
  { shownFolder, oneHome }: { readonly shownFolder: DocFolderSelection; readonly oneHome: boolean },
): DocRowColumns {
  return {
    folder: docs.some((doc) => doc.folder != null && doc.folder !== shownFolder),
    home: !oneHome,
  };
}

/** What a Doc's status mark says to someone who cannot see it, and in its tooltip. */
export function docStatusLabel(doc: Pick<DocDto, "status" | "settled_version">): string {
  if (doc.status === "settled") return "Settled";
  if (doc.status === "archived") return "Archived";
  return doc.settled_version === null ? "Working" : `Working (settled v${doc.settled_version} before)`;
}
