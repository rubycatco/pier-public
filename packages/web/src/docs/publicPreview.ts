/**
 * Pure helpers for the Doc public preview workflow: splitting a source Doc into
 * selectable sections, tracking unsaved draft edits, and gating owner approval.
 */

import type { DocPublicationDraftDto } from "@pier/shared/protocol";

export interface DocSection {
  readonly id: string;
  /** 0 for leading text before the first heading, 1–3 for `#`, `##`, `###`. */
  readonly level: number;
  readonly heading: string;
  readonly text: string;
  readonly lineCount: number;
}

const FENCE_OPEN = /^\s{0,3}(`{3,}|~{3,})/;
const HEADING_LINE = /^(#{1,3})\s+(.+?)\s*#*\s*$/;

/**
 * Splits Markdown into selectable sections at h1–h3 headings while ignoring
 * `#` lines inside fenced code blocks.
 */
export function splitDocSections(content: string): DocSection[] {
  if (content.trim() === "") return [];
  const lines = content.split("\n");
  const sections: { readonly level: number; readonly heading: string; readonly lines: string[] }[] = [];
  let current: { readonly level: number; readonly heading: string; readonly lines: string[] } | undefined;
  let fenceChar: string | undefined;
  let fenceLength = 0;

  for (const line of lines) {
    if (fenceChar !== undefined) {
      current?.lines.push(line);
      const closing = new RegExp(`^\\s{0,3}${fenceChar}{${fenceLength},}\\s*$`);
      if (closing.test(line)) {
        fenceChar = undefined;
        fenceLength = 0;
      }
      continue;
    }

    const fence = FENCE_OPEN.exec(line);
    if (fence?.[1] !== undefined) {
      fenceChar = fence[1][0];
      fenceLength = fence[1].length;
      if (current === undefined) {
        current = { level: 0, heading: "Introduction", lines: [] };
        sections.push(current);
      }
      current.lines.push(line);
      continue;
    }

    const heading = HEADING_LINE.exec(line);
    if (heading?.[1] !== undefined && heading[2] !== undefined) {
      current = { level: heading[1].length, heading: heading[2].trim(), lines: [line] };
      sections.push(current);
      continue;
    }

    if (current === undefined) {
      if (line.trim() === "") continue;
      current = { level: 0, heading: "Introduction", lines: [line] };
      sections.push(current);
    } else {
      current.lines.push(line);
    }
  }

  return sections
    .map((section, index) => {
      const text = section.lines.join("\n").trim();
      return {
        id: section.level === 0 ? `intro-${index}` : `section-${index}`,
        level: section.level,
        heading: section.heading,
        text,
        lineCount: text === "" ? 0 : text.split("\n").length,
      };
    })
    .filter((section) => section.text !== "");
}

/** Joins the selected sections back into Markdown in their original order. */
export function assembleSelectedSections(sections: readonly DocSection[], selectedIds: ReadonlySet<string>): string {
  return sections
    .filter((section) => selectedIds.has(section.id))
    .map((section) => section.text)
    .join("\n\n");
}

export interface DraftFormValues {
  readonly title: string;
  readonly content: string;
  readonly byline: string;
}

const normalizeByline = (value: string): string | null => {
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
};

/** True when the form has no saved draft yet or differs from the saved draft by even one character. */
export function isDraftDirty(form: DraftFormValues, saved: DocPublicationDraftDto | null): boolean {
  if (saved === null) return true;
  return form.title.trim() !== saved.title || form.content !== saved.content || normalizeByline(form.byline) !== saved.byline;
}

/**
 * Revision sent as `expected_revision` on a conditional draft save.
 * Uses the revision the editor started from (0 when creating the first draft)
 * unless the user explicitly confirmed saving over a newer revision after a conflict.
 */
export function expectedRevisionForSave(baseRevision: number, overrideRevision?: number | null): number {
  if (overrideRevision === undefined) return Math.max(0, baseRevision);
  return overrideRevision === null ? 0 : Math.max(0, overrideRevision);
}

/**
 * Reconciles editor form state when a draft save completes: normalizes to the server's
 * saved values only if the user has not continued editing while the save was in flight.
 */
export function reconcileFormAfterSave(
  current: DraftFormValues,
  submitted: DraftFormValues,
  saved: Pick<DocPublicationDraftDto, "title" | "content" | "byline">,
): DraftFormValues {
  if (current.title !== submitted.title || current.content !== submitted.content || current.byline !== submitted.byline) {
    return current;
  }
  return { title: saved.title, content: saved.content, byline: saved.byline ?? "" };
}

export type PublishGate = { readonly ok: true } | { readonly ok: false; readonly reason: string };

/** Decides whether the Publish / Update button can be enabled for the reviewed draft on screen. */
export function evaluatePublishGate(input: {
  readonly canPublish: boolean;
  readonly draft: DocPublicationDraftDto | null;
  readonly dirty: boolean;
  readonly warningsAcknowledged: boolean;
  readonly previewConfirmed: boolean;
}): PublishGate {
  if (!input.canPublish) return { ok: false, reason: "Only a human workspace owner can publish public previews." };
  if (input.draft === null) return { ok: false, reason: "Save a draft first to run server preflight and generate the visitor preview." };
  if (input.dirty) return { ok: false, reason: "Save your latest edits so preflight and the visitor preview match before publishing." };
  if (input.draft.preflight.blocked) return { ok: false, reason: "Remove all blocking preflight items before publishing." };
  const hasWarnings = input.draft.preflight.findings.some((finding) => finding.severity === "warn");
  if (hasWarnings && !input.warningsAcknowledged) return { ok: false, reason: "Confirm that you have reviewed the preflight warnings." };
  if (!input.previewConfirmed) return { ok: false, reason: "Confirm that you have reviewed the exact visitor preview above." };
  return { ok: true };
}

export interface PublicPreviewLocalEdit {
  readonly form: DraftFormValues;
  readonly baseRevision: number;
  readonly sourceVersion: number;
}

export interface PublicPreviewBaseline {
  readonly form: DraftFormValues;
  readonly baseRevision: number;
  readonly sourceVersion: number;
}

const sameFormValues = (left: DraftFormValues, right: DraftFormValues): boolean =>
  left.title === right.title && left.content === right.content && left.byline === right.byline;

/**
 * Session-scoped memory of unsaved `DocPublicPreview` form edits per Doc reference,
 * so dismissing the preview with `Escape` or `Back to Doc` never discards work in progress,
 * while clean previews still load the freshest server state on reopen.
 */
export class PublicPreviewEditStore {
  readonly #edits = new Map<string, PublicPreviewLocalEdit>();

  get(docRef: string): PublicPreviewLocalEdit | undefined {
    return this.#edits.get(docRef.toUpperCase());
  }

  /** Records `edit` when it diverges from `baseline`, or clears any stored entry once back at `baseline`. */
  record(docRef: string, edit: PublicPreviewLocalEdit, baseline: PublicPreviewBaseline): void {
    const key = docRef.toUpperCase();
    if (
      sameFormValues(edit.form, baseline.form) &&
      edit.baseRevision === baseline.baseRevision &&
      edit.sourceVersion === baseline.sourceVersion
    ) {
      this.#edits.delete(key);
      return;
    }
    this.#edits.set(key, edit);
  }

  clear(docRef: string): void {
    this.#edits.delete(docRef.toUpperCase());
  }
}

/** Derives the plain-text `.txt` twin URL for an active `/p/<token>` public preview URL. */
export function publicPreviewTextUrl(liveUrl: string | null): string | null {
  if (liveUrl === null) return null;
  const trimmed = liveUrl.trim();
  if (trimmed === "") return null;
  return trimmed.endsWith(".txt") ? trimmed : `${trimmed}.txt`;
}
