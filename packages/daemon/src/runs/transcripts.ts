/**
 * Each Run's transcript, kept on this machine as `<pierHome>/transcripts/<runId>.jsonl`:
 * one `RunLogEntry` per line, in order (docs/DESIGN.md §8, item 11). They outlive
 * their Run, whose own directory goes when it stops, and are sent to the server
 * only when someone asks (`run:logs_request`). One older than `TRANSCRIPT_DAYS` is
 * deleted when a daemon starts.
 */

import { appendFile, mkdir, open, readdir, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";

import { RUN_LOG_LIMITS, UUID_PATTERN, type RunLogEntry, type RunLogsFrame } from "@pier/shared/protocol";

export const TRANSCRIPT_DAYS = 30;

const directoryOf = (pierHome: string): string => join(pierHome, "transcripts");
const fileOf = (pierHome: string, runId: string): string => {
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
  const file = fileOf(pierHome, runId);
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
        line = `${JSON.stringify({ at: entry.at, kind: "text", text: "[The transcript reached its size limit; nothing after this was kept.]" } satisfies RunLogEntry)}\n`;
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
 * A Run this machine kept no transcript of has none.
 */
export async function readTranscript(pierHome: string, runId: string, after: number | undefined): Promise<Omit<RunLogsFrame, "type" | "request_id">> {
  const text = await readFile(fileOf(pierHome, runId), "utf8").catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  });
  // A line cut short by a daemon that died while writing it is no entry, and is not counted: entry numbers are
  // the cursor `--after` pages by.
  const lines = text.split("\n").flatMap((line): { entry: RunLogEntry; size: number }[] => {
    if (line === "") return [];
    try {
      return [{ entry: JSON.parse(line) as RunLogEntry, size: Buffer.byteLength(line) + 1 }];
    } catch {
      return [];
    }
  });
  const sizes = lines.map((line) => line.size);
  let [from, to] = [0, 0];
  let budget = RUN_LOG_LIMITS.answerBytes;
  if (after === undefined) {
    // Back from the end. At least one entry, so that a long one is not stuck behind the limit.
    for (to = lines.length, from = to; from > 0 && (from === to || (sizes[from - 1] ?? 0) <= budget); from -= 1) budget -= sizes[from - 1] ?? 0;
  } else {
    for (from = Math.min(after, lines.length), to = from; to < lines.length && (to === from || (sizes[to] ?? 0) <= budget); to += 1) budget -= sizes[to] ?? 0;
  }
  const entries = lines.slice(from, to).map((line) => line.entry);
  return { first: from, entries, total: lines.length };
}

/** Deletes the transcripts last written more than `TRANSCRIPT_DAYS` ago. */
export async function pruneTranscripts(pierHome: string, now = Date.now()): Promise<void> {
  const names = await readdir(directoryOf(pierHome)).catch(() => []);
  for (const name of names) {
    const file = join(directoryOf(pierHome), name);
    const { mtimeMs } = await stat(file).catch(() => ({ mtimeMs: now }));
    if (now - mtimeMs > TRANSCRIPT_DAYS * 24 * 60 * 60 * 1_000) await rm(file, { force: true });
  }
}
