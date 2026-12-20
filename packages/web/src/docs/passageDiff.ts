import { diffWordsWithSpace } from "diff";

export interface PassagePart {
  readonly value: string;
  readonly added?: boolean;
  readonly removed?: boolean;
}

/**
 * Preserve both Markdown sources exactly. Bound the work for a large rewrite on the browser's main thread, and to
 * `timeout` milliseconds when given: past either, both passages are given whole.
 */
export function passageDiff(before: string, after: string, timeout?: number): readonly PassagePart[] {
  const parts = diffWordsWithSpace(before, after, { maxEditLength: 256, ...(timeout === undefined ? {} : { timeout }) });
  return parts ?? [{ value: before, removed: true }, { value: after, added: true }];
}
