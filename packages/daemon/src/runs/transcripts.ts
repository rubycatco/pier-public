/**
 * Each Run's transcript, kept on this machine as `<pierHome>/transcripts/<runId>.jsonl`:
 * one `RunLogEntry` per line, in order (docs/DESIGN.md §8, item 11). They outlive
 * their Run, whose own directory goes when it stops, and are sent to the server
 * only when someone asks (`run:logs_request`); they are never uploaded otherwise.
 * One not written for `TRANSCRIPT_DAYS` (30) is deleted once a daemon has started.
 *
 * An entry is an input (mid-turn deliveries included), a text, readable
 * reasoning, a tool call (one entry at its end: name, input, output, success,
 * exit code), a turn's end, a compaction, or the runtime's exit; a sub-agent's
 * entries carry `sub_agent`. Each text is capped at `RUN_LOG_LIMITS.textLength`
 * (8,000 characters) and each file at `transcriptBytes` (20 MB), after which one
 * entry says so and nothing more is written. One answer holds at most
 * `answerBytes` (about 400 KB) of entries.
 */

import { appendFile, mkdir, open, readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";

import { RUN_LOG_LIMITS, UUID_PATTERN, type RunLogEntry, type RunLogsFrame } from "@pier/shared/protocol";

import { bytesOf, entryOn, rememberTranscripts, type TranscriptMemory } from "./transcriptPlaces.ts";

export const TRANSCRIPT_DAYS = 30;
/** The last entry of a transcript that reached `RUN_LOG_LIMITS.transcriptBytes`. */
export const TRANSCRIPT_FULL = "[The transcript reached its size limit; nothing after this was kept.]";

const directoryOf = (pierHome: string): string => join(pierHome, "transcripts");
export const transcriptFile = (pierHome: string, runId: string): string => {
  if (!UUID_PATTERN.test(runId)) throw new Error(`"${runId}" is not a Run id`);
  return join(directoryOf(pierHome), `${runId}.jsonl`);
};

async function lastByte(file: string, size: number): Promise<number | undefined> {
  const handle = await open(file, "r");
  try {
    const { buffer } = await handle.read(Buffer.alloc(1), 0, 1, size - 1);
    return buffer[0];
  } finally {
    await handle.close();
  }
}

export interface Transcript {
  append(entry: RunLogEntry): void;
  /** Resolves once everything appended so far is on disk. */
  flushed(): Promise<void>;
}

/**
 * Appends to the Run's transcript, continuing one an earlier daemon wrote. Past
 * `RUN_LOG_LIMITS.transcriptBytes` it writes one entry that says so, and nothing more.
 */
export async function openTranscript(pierHome: string, runId: string): Promise<Transcript> {
  const file = transcriptFile(pierHome, runId);
  await mkdir(directoryOf(pierHome), { recursive: true, mode: 0o700 });
  let bytes = await stat(file).then(
    (found) => found.size,
    () => 0,
  );
  // A daemon that died mid-line left it unended; the next entry starts on a line of its own.
  let unended = bytes > 0 && (await lastByte(file, bytes)) !== 0x0a;
  let full = false;
  let writing = Promise.resolve();
  return {
    append(entry) {
      if (full) return;
      let line = `${unended ? "\n" : ""}${JSON.stringify(entry)}\n`;
      unended = false;
      if (bytes + Buffer.byteLength(line) > RUN_LOG_LIMITS.transcriptBytes) {
        full = true;
        line = `${JSON.stringify({ at: entry.at, kind: "text", text: TRANSCRIPT_FULL } satisfies RunLogEntry)}\n`;
      }
      bytes += Buffer.byteLength(line);
      // In order, and a failed write costs only its own entry.
      writing = writing
        .then(() => appendFile(file, line, { mode: 0o600 }))
        .catch((error: unknown) => console.error(`Writing the transcript of Run ${runId} failed:`, error));
    },
    flushed: () => writing,
  };
}

/**
 * The entries from number `after` on, or without it the newest ones: as many as fit `RUN_LOG_LIMITS.answerBytes`.
 * A Run this machine kept no transcript of has none. With the same `memory`, asking again reads only what is new.
 */
export async function readTranscript(
  pierHome: string,
  runId: string,
  after: number | undefined,
  memory: TranscriptMemory = rememberTranscripts(),
): Promise<Omit<RunLogsFrame, "type" | "request_id">> {
  const file = transcriptFile(pierHome, runId);
  // A line cut short by a daemon that died while writing it is no entry, and is not counted: entry numbers are
  // the cursor `--after` pages by.
  const { starts, sizes } = (await memory.placesIn(file)) ?? { starts: [], sizes: [] };
  let [from, to] = [0, 0];
  let budget = RUN_LOG_LIMITS.answerBytes;
  if (after === undefined) {
    // Back from the end. At least one entry, so that a long one is not stuck behind the limit.
    for (to = sizes.length, from = to; from > 0 && (from === to || (sizes[from - 1] ?? 0) <= budget); from -= 1) budget -= sizes[from - 1] ?? 0;
  } else {
    for (from = Math.min(after, sizes.length), to = from; to < sizes.length && (to === from || (sizes[to] ?? 0) <= budget); to += 1) budget -= sizes[to] ?? 0;
  }
  return { first: from, entries: from === to ? [] : await entriesIn(file, starts[from] ?? 0, (starts[to - 1] ?? 0) + (sizes[to - 1] ?? 0)), total: sizes.length };
}

/** The entries in this part of the file, which begins and ends with one. */
async function entriesIn(file: string, start: number, end: number): Promise<RunLogEntry[]> {
  const handle = await open(file, "r");
  try {
    const lines = (await bytesOf(handle, start, end)).toString("utf8").split("\n");
    return lines.flatMap((line) => {
      const entry = entryOn(line);
      return entry === undefined ? [] : [entry];
    });
  } finally {
    await handle.close();
  }
}

/** Deletes the transcripts last written more than `TRANSCRIPT_DAYS` ago. One that cannot be is left for the next time, and said. */
export async function pruneTranscripts(pierHome: string, now = Date.now()): Promise<void> {
  const names = await readdir(directoryOf(pierHome)).catch(() => []);
  const failed: unknown[] = [];
  for (const name of names) {
    const file = join(directoryOf(pierHome), name);
    const { mtimeMs } = await stat(file).catch(() => ({ mtimeMs: now }));
    if (now - mtimeMs > TRANSCRIPT_DAYS * 24 * 60 * 60 * 1_000) await rm(file, { force: true }).catch((error: unknown) => failed.push(error));
  }
  if (failed.length > 0) console.error(`Deleting ${failed.length} old transcripts failed; the next daemon tries again. The first:`, failed[0]);
}
