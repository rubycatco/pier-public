/** The end of a background process's log as plain text, as its conversation shows it (`bg:output`). */

import type { FileHandle } from "node:fs/promises";

import { BACKGROUND_OUTPUT_LIMITS, type BackgroundOutput } from "@pier/shared/protocol";

/** How much of the log's end is read: more than an answer holds, since colors and redrawn lines are left out. */
const WINDOW_BYTES = 128 * 1024;

// oxlint-disable no-control-regex -- Control characters are what these take out.
/** Terminal sequences: `ESC [ … m` and the like, titles and links (`ESC ] …`), strings (`ESC P …`), and short ones. */
const TERMINAL = /\u001B(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001B]*(?:\u0007|\u001B\\)?|[PX^_][^\u001B]*(?:\u001B\\)?|[ -/]*[0-~])/g;
/** Control characters but tab and carriage return, and those that change the direction of the text around them. */
const UNPRINTED = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069]/g;
// oxlint-enable no-control-regex

/** One line as a terminal would leave it: a progress bar redrawn with carriage returns is what it drew last. */
function plainLine(row: string): string {
  const drawn = row.replace(TERMINAL, "").replace(UNPRINTED, "").split("\r");
  const line = (drawn.findLast((part) => part.trim() !== "") ?? "").trimEnd();
  return line.length > BACKGROUND_OUTPUT_LIMITS.lineLength ? `${line.slice(0, BACKGROUND_OUTPUT_LIMITS.lineLength)}…` : line;
}

/** The last `wanted` lines of `text`, which is the end of a log; `whole` when it is all of it. */
export function tailOf(text: string, whole: boolean, wanted: number): BackgroundOutput {
  const rows = text.split("\n");
  // What comes before the first line break is the end of a line whose start was not read.
  if (!whole && rows.length > 1) rows.shift();
  const lines = rows.map(plainLine);
  while (lines.at(-1) === "") lines.pop();
  let from = lines.length;
  let budget: number = BACKGROUND_OUTPUT_LIMITS.bytes;
  while (from > 0 && lines.length - from < wanted) {
    budget -= Buffer.byteLength(lines[from - 1] ?? "") + 1;
    if (budget < 0) break;
    from -= 1;
  }
  return { lines: lines.slice(from), truncated: !whole || from > 0 };
}

export async function readTail(log: FileHandle, wanted: number): Promise<BackgroundOutput> {
  const { size } = await log.stat();
  const length = Math.min(size, WINDOW_BYTES);
  const { buffer, bytesRead } = await log.read(Buffer.alloc(length), 0, length, size - length);
  return tailOf(buffer.toString("utf8", 0, bytesRead), length === size, wanted);
}
