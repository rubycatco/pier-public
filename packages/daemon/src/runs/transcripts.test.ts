import { appendFile, mkdir, mkdtemp, readdir, readFile, rm, stat, truncate, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { RUN_LOG_LIMITS, type RunLogEntry } from "@pier/shared/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { rememberTranscripts, type TranscriptMemory } from "./transcriptPlaces.ts";
import { openTranscript, pruneTranscripts, readTranscript } from "./transcripts.ts";

const RUN = "5e000000-0000-4000-8000-000000000001";
const at = "2026-12-05T10:00:00.000Z";
const text = (value: string): RunLogEntry => ({ at, kind: "text", text: value });
const line = (value: string): string => `${JSON.stringify(text(value))}\n`;

const daysAgo = (days: number) => new Date(Date.now() - days * 24 * 60 * 60 * 1_000);

let home: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "pier-transcripts-"));
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

async function write(entries: readonly RunLogEntry[]): Promise<void> {
  const transcript = await openTranscript(home, RUN);
  for (const entry of entries) transcript.append(entry);
  await transcript.flushed();
}

describe("a Run's transcript", () => {
  it("pages forward from an entry number, and without one gives the newest that fit an answer", async () => {
    // Each entry about a quarter of an answer: four do not fit, three do.
    const big = "x".repeat(RUN_LOG_LIMITS.answerBytes / 4);
    await write(["a", "b", "c", "d", "e"].map((name) => text(name + big)));

    const newest = await readTranscript(home, RUN, undefined);
    expect(newest.total).toBe(5);
    expect(newest.first).toBe(2);
    expect(newest.entries.map((entry) => (entry.kind === "text" ? entry.text[0] : ""))).toEqual(["c", "d", "e"]);

    const fromOne = await readTranscript(home, RUN, 1);
    expect(fromOne.first).toBe(1);
    expect(fromOne.entries.map((entry) => (entry.kind === "text" ? entry.text[0] : ""))).toEqual(["b", "c", "d"]);

    expect(await readTranscript(home, RUN, 5)).toEqual({ first: 5, entries: [], total: 5 });
  });

  it("gives one entry that alone is larger than an answer rather than none", async () => {
    await write([text("small"), text("y".repeat(RUN_LOG_LIMITS.answerBytes + 10))]);
    expect((await readTranscript(home, RUN, 1)).entries).toHaveLength(1);
    expect((await readTranscript(home, RUN, undefined)).first).toBe(1);
  });

  it("continues one an earlier daemon wrote, and leaves out a last line cut short", async () => {
    await write([text("one")]);
    await appendFile(join(home, "transcripts", `${RUN}.jsonl`), '{"at":"x","kind":"te');
    expect(await readTranscript(home, RUN, 0)).toEqual({ first: 0, entries: [text("one")], total: 1 });

    // The next daemon's entry does not run into the cut line.
    await write([text("two")]);
    expect((await readTranscript(home, RUN, 0)).entries).toEqual([text("one"), text("two")]);

    // A cut line that happens to end in "}" is no entry either, and entry numbers count only entries.
    await appendFile(join(home, "transcripts", `${RUN}.jsonl`), '{"at":"x","kind":"text","text":"a {b}\n');
    await write([text("three")]);
    expect(await readTranscript(home, RUN, 2)).toEqual({ first: 2, entries: [text("three")], total: 3 });
  });

  describe("followed by a reader that asks again and again", () => {
    let file: string;
    let memory: TranscriptMemory;
    beforeEach(async () => {
      file = join(home, "transcripts", `${RUN}.jsonl`);
      memory = rememberTranscripts();
      await write([]);
    });
    /** What is new after `after`, the same as reading the whole file says it is. */
    const next = async (after: number | undefined): Promise<{ texts: string[]; total: number }> => {
      const found = await readTranscript(home, RUN, after, memory);
      expect(found).toEqual(await readTranscript(home, RUN, after));
      return { texts: found.entries.map((entry) => (entry.kind === "text" ? entry.text : "")), total: found.total };
    };

    it("gives each entry once, also one that was read half written, and none for a line that stays cut", async () => {
      expect(await next(0)).toEqual({ texts: [], total: 0 });
      await writeFile(file, line("one") + line("two, 二"));
      expect(await next(0)).toEqual({ texts: ["one", "two, 二"], total: 2 });
      expect(await next(2)).toEqual({ texts: [], total: 2 });

      // Cut inside a character, then written to its end but for the newline, then ended.
      const three = Buffer.from(line("three, 三"));
      const cut = three.indexOf(Buffer.from("三")) + 1;
      await appendFile(file, three.subarray(0, cut));
      expect(await next(2)).toEqual({ texts: [], total: 2 });
      await appendFile(file, three.subarray(cut, -1));
      expect(await next(2)).toEqual({ texts: ["three, 三"], total: 3 });
      expect(await next(3)).toEqual({ texts: [], total: 3 });
      await appendFile(file, "\n");
      expect(await next(3)).toEqual({ texts: [], total: 3 });

      // A daemon died mid-line; the next one goes on below it.
      await appendFile(file, '{"at":"x","kind":"te');
      expect(await next(3)).toEqual({ texts: [], total: 3 });
      await write([text("four")]);
      expect(await next(3)).toEqual({ texts: ["four"], total: 4 });
      expect(await next(1)).toEqual({ texts: ["two, 二", "three, 三", "four"], total: 4 });
      expect(await next(undefined)).toEqual({ texts: ["one", "two, 二", "three, 三", "four"], total: 4 });
    });

    it("begins again when the file was cut short or another took its place, also one that is longer", async () => {
      await writeFile(file, line("one") + line("two") + line("three"));
      expect((await next(0)).total).toBe(3);

      await truncate(file, Buffer.byteLength(line("one")));
      expect(await next(0)).toEqual({ texts: ["one"], total: 1 });

      // Longer than what was read, in the same file and in a new one.
      await writeFile(file, line("a") + line("b") + line("c") + line("d"));
      expect(await next(0)).toEqual({ texts: ["a", "b", "c", "d"], total: 4 });
      await rm(file);
      expect(await next(0)).toEqual({ texts: [], total: 0 });
      await writeFile(file, ["e", "f", "g", "h", "i"].map(line).join(""));
      expect(await next(1)).toEqual({ texts: ["f", "g", "h", "i"], total: 5 });
    });

    it("does not read a file that did not change, and reads one that grew from where it was read to", async () => {
      const then = daysAgo(1);
      // The first line is made no entry behind its back, which only reading it again would tell.
      const spoil = async (content: string): Promise<void> => {
        await writeFile(file, content);
        await utimes(file, then, then);
        expect((await next(0)).total).toBe(2);
        await writeFile(file, `x${content.slice(1)}`);
      };
      await spoil(line("one") + line("two"));
      await utimes(file, then, then);
      expect(await readTranscript(home, RUN, 2, memory)).toEqual({ first: 2, entries: [], total: 2 });

      // Far from where it was read to, and then the file grows.
      memory = rememberTranscripts();
      await spoil(line("o".repeat(500)) + line("two"));
      await appendFile(file, line("three"));
      expect(await readTranscript(home, RUN, 2, memory)).toEqual({ first: 2, entries: [text("three")], total: 3 });
      expect((await readTranscript(home, RUN, 0)).total).toBe(2);
    });

    it("gives many that ask at once the same, and forgets the one asked for longest ago beyond its limits", async () => {
      await writeFile(file, line("one"));
      await next(0);
      await appendFile(file, line("two"));
      const answers = await Promise.all(Array.from({ length: 10 }, () => readTranscript(home, RUN, 1, memory)));
      for (const answer of answers) expect(answer).toEqual({ first: 1, entries: [text("two")], total: 2 });
      expect(await next(1)).toEqual({ texts: ["two"], total: 2 });

      for (const limits of [{ transcripts: 1, entries: 100 }, { transcripts: 5, entries: 2 }, { transcripts: 5, entries: 0 }]) {
        memory = rememberTranscripts(limits);
        expect((await next(0)).total).toBe(2);
        const other = "5e000000-0000-4000-8000-000000000003";
        await writeFile(join(home, "transcripts", `${other}.jsonl`), line("another's"));
        expect((await readTranscript(home, other, 0, memory)).total).toBe(1);
        expect((await next(0)).total).toBe(2);
      }
    });
  });

  it("stops at its size limit with one entry that says so", async () => {
    const file = join(home, "transcripts", `${RUN}.jsonl`);
    await write([text("start")]);
    // Grow the file to just under the limit without writing 20 MB.
    await truncate(file, RUN_LOG_LIMITS.transcriptBytes - 50);
    await write([text("z".repeat(100)), text("LATER-ENTRY")]);

    const tail = (await readFile(file, "utf8")).slice(RUN_LOG_LIMITS.transcriptBytes - 50);
    expect(tail).toContain("size limit");
    expect(tail).not.toContain("LATER-ENTRY");
    expect((await stat(file)).size).toBeLessThan(RUN_LOG_LIMITS.transcriptBytes + 200);
  });

  it("is only readable by its owner", async () => {
    await write([text("secret")]);
    expect((await stat(join(home, "transcripts", `${RUN}.jsonl`))).mode & 0o077).toBe(0);
  });

  it("is none for a Run this machine never ran, and refuses a name that is no Run id", async () => {
    expect(await readTranscript(home, RUN, undefined)).toEqual({ first: 0, entries: [], total: 0 });
    await expect(readTranscript(home, "../secrets", undefined)).rejects.toThrow("not a Run id");
  });

  it("is deleted once untouched for 30 days", async () => {
    const OLD = "5e000000-0000-4000-8000-000000000002";
    await write([text("recent")]);
    const old = join(home, "transcripts", `${OLD}.jsonl`);
    await writeFile(old, `${JSON.stringify(text("old"))}\n`);
    await utimes(old, daysAgo(31), daysAgo(31));
    await utimes(join(home, "transcripts", `${RUN}.jsonl`), daysAgo(29), daysAgo(29));

    await pruneTranscripts(home);

    expect((await readTranscript(home, OLD, undefined)).total).toBe(0);
    expect((await readTranscript(home, RUN, undefined)).total).toBe(1);
  });

  it("is deleted also when others cannot be, which is said once (T-2376)", async () => {
    const said = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const directory = join(home, "transcripts");
    await mkdir(directory, { recursive: true });
    // `rm` refuses a directory: two of them among the files, so that some file comes after a refusal in any order.
    const names = Array.from({ length: 8 }, (_, i) => `5e000000-0000-4000-8000-00000000001${i}.jsonl`);
    for (const [i, name] of names.entries()) {
      await (i === 2 || i === 5 ? mkdir(join(directory, name)) : writeFile(join(directory, name), ""));
      await utimes(join(directory, name), daysAgo(31), daysAgo(31));
    }

    await pruneTranscripts(home);

    expect((await readdir(directory)).toSorted()).toEqual([names[2], names[5]]);
    expect(said).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("Deleting 2 old transcripts failed"), expect.any(Error));
    said.mockRestore();
  });
});
