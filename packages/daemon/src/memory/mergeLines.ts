/**
 * Joins two changes of one text by its lines, for notes that two computers, or an agent and a person, wrote at the
 * same time at the same place (`agentMemory.ts`): a line that either side removed is gone, and what either side wrote
 * is there.
 *
 * git's own `union` merge keeps both sides too, but brings back the lines one of them had removed next to it, so that
 * a tidied memory would grow again. Here only two lines written in place of the same one stand side by side.
 */

import { diffArrays } from "diff";

/** Two texts further apart than this many lines removed and added are not compared: it would hold up the daemon. */
const MAX_EDITS = 4_000;

interface Changes {
  /** The lines of the base that are gone, by index. */
  readonly gone: ReadonlySet<number>;
  /** What was written before each line of the base, and after the last. What takes the place of lines stands before them. */
  readonly written: readonly (readonly string[])[];
}

function changesOf(base: readonly string[], side: readonly string[]): Changes | undefined {
  const parts = diffArrays([...base], [...side], { maxEditLength: MAX_EDITS });
  if (parts === undefined) return undefined;
  const gone = new Set<number>();
  const written: string[][] = Array.from({ length: base.length + 1 }, () => []);
  /** The line of the base the comparison is at, and where the lines changed just before it begin. */
  let at = 0;
  let from = 0;
  for (const { added, removed, value } of parts) {
    if (added) {
      written[from]?.push(...value);
      continue;
    }
    if (removed) for (const offset of value.keys()) gone.add(at + offset);
    at += value.length;
    if (!removed) from = at;
  }
  return { gone, written };
}

const linesOf = (text: string): string[] => (text === "" ? [] : text.replace(/\n$/, "").split("\n"));

/**
 * `base` with what `first` and `second` changed in it, or undefined when they are too far from it to compare. What
 * the two wrote at one place stands whole, one after the other, so that no entry or code block of one is mixed with
 * the other's; once when they wrote the same.
 */
export function mergeLines(base: string, first: string, second: string): string | undefined {
  const lines = linesOf(base);
  const one = changesOf(lines, linesOf(first));
  const other = changesOf(lines, linesOf(second));
  if (one === undefined || other === undefined) return undefined;

  const merged: string[] = [];
  for (let index = 0; index <= lines.length; index += 1) {
    const [here, there] = [one.written[index] ?? [], other.written[index] ?? []];
    merged.push(...here, ...(here.join("\n") === there.join("\n") ? [] : there));
    const line = lines[index];
    if (line !== undefined && !one.gone.has(index) && !other.gone.has(index)) merged.push(line);
  }
  if (merged.length === 0) return "";
  return `${merged.join("\n")}${first.endsWith("\n") || second.endsWith("\n") ? "\n" : ""}`;
}
