import { appendFile, mkdtemp, readFile, rm, stat, truncate, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { RUN_LOG_LIMITS, type RunLogEntry } from "@pier/shared/protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { openTranscript, pruneTranscripts, readTranscript } from "./transcripts.ts";

const RUN = "5e000000-0000-4000-8000-000000000001";
const at = "2026-12-05T10:00:00.000Z";
const text = (value: string): RunLogEntry => ({ at, kind: "text", text: value });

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
});
