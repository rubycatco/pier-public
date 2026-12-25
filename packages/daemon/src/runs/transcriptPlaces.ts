/**
 * Where the entries of transcripts that were read lately are in their files, so that a reader who follows a Run
 * (`pier runs logs -f` asks every 2 seconds) is not taken through the whole transcript each time: a file that did
 * not change is not opened, and one that grew is read from where it was read to.
 *
 * A transcript only ever grows. One that did anything else, cut short or replaced by another, is read anew.
 */

import { open, stat, type FileHandle } from "node:fs/promises";

import type { RunLogEntry } from "@pier/shared/protocol";

/** How many transcripts are remembered, and how many entries of them together: about 3 MB of numbers. */
const REMEMBERED = { transcripts: 20, entries: 200_000 } as const;
/** How much of what was read last is kept, to tell a file that grew from another one in its place. */
const TAIL_BYTES = 200;
const NEWLINE = 0x0a;

/** Which bytes of the file each entry takes, its line's end included. */
export interface TranscriptPlaces {
  readonly starts: readonly number[];
  readonly sizes: readonly number[];
}

interface Known extends TranscriptPlaces {
  readonly starts: number[];
  readonly sizes: number[];
  ino: number;
  size: number;
  mtimeMs: number;
  /** Everything before this byte is whole lines, and read. */
  end: number;
  /** The last bytes before `end`. */
  tail: Buffer;
  /** The last entry is a whole one whose line has not ended: it is looked at again when the file grew. */
  unended: boolean;
}

export interface TranscriptMemory {
  /** The entries of a transcript as it is now; undefined when there is no such file. */
  placesIn(file: string): Promise<TranscriptPlaces | undefined>;
}

/** The entry on a line; undefined for a line cut short by a daemon that died while writing it, which is no entry. */
export function entryOn(line: string): RunLogEntry | undefined {
  if (line === "") return undefined;
  try {
    return JSON.parse(line) as RunLogEntry;
  } catch {
    return undefined;
  }
}

/** The file's bytes from `start` up to `end`, or up to where it ends. */
export async function bytesOf(handle: FileHandle, start: number, end: number): Promise<Buffer> {
  const buffer = Buffer.alloc(end - start);
  let read = 0;
  while (read < buffer.length) {
    const { bytesRead } = await handle.read(buffer, read, buffer.length - read, start + read);
    if (bytesRead === 0) break;
    read += bytesRead;
  }
  return buffer.subarray(0, read);
}

/** Takes in what the file has after `known.end`. False when what is before it is not what was read. */
async function readOn(file: string, known: Known): Promise<boolean> {
  const handle = await open(file, "r");
  try {
    const { ino, size, mtimeMs } = await handle.stat();
    const from = known.end - known.tail.length;
    const bytes = size < known.end ? undefined : await bytesOf(handle, from, size);
    if (bytes === undefined || (known.end > 0 && ino !== known.ino) || !bytes.subarray(0, known.tail.length).equals(known.tail)) return false;
    if (known.unended) {
      known.starts.pop();
      known.sizes.pop();
    }
    let at = known.tail.length;
    for (let newline = bytes.indexOf(NEWLINE, at); newline !== -1; newline = bytes.indexOf(NEWLINE, at)) {
      if (entryOn(bytes.toString("utf8", at, newline)) !== undefined) {
        known.starts.push(from + at);
        known.sizes.push(newline + 1 - at);
      }
      at = newline + 1;
    }
    known.unended = entryOn(bytes.toString("utf8", at)) !== undefined;
    if (known.unended) {
      known.starts.push(from + at);
      known.sizes.push(bytes.length + 1 - at);
    }
    Object.assign(known, { ino, size: from + bytes.length, mtimeMs, end: from + at, tail: Buffer.from(bytes.subarray(Math.max(0, at - TAIL_BYTES), at)) });
    return true;
  } finally {
    await handle.close();
  }
}

export function rememberTranscripts(limits: { readonly transcripts: number; readonly entries: number } = REMEMBERED): TranscriptMemory {
  /** By file, the one asked for last at the end. */
  const remembered = new Map<string, Known>();
  return {
    async placesIn(file) {
      const now = await stat(file).catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw error;
      });
      // Taken out while it is read on: one that asks meanwhile reads the whole file, and adds nothing twice.
      let known = remembered.get(file);
      remembered.delete(file);
      if (now === undefined) return undefined;
      if (known === undefined || known.ino !== now.ino || known.size !== now.size || known.mtimeMs !== now.mtimeMs) {
        if (known === undefined || !(await readOn(file, known))) {
          known = { starts: [], sizes: [], ino: now.ino, size: 0, mtimeMs: 0, end: 0, tail: Buffer.alloc(0), unended: false };
          await readOn(file, known);
        }
      }
      remembered.set(file, known);
      let entries = 0;
      for (const each of remembered.values()) entries += each.starts.length;
      for (const [oldest, { starts }] of remembered) {
        if (remembered.size <= limits.transcripts && entries <= limits.entries) break;
        remembered.delete(oldest);
        entries -= starts.length;
      }
      // Its own copy: the next one to read on adds to what is remembered.
      return { starts: [...known.starts], sizes: [...known.sizes] };
    },
  };
}
