import { appendFile, mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { RUN_LOG_LIMITS, type RunContextPartsDto, type RunLogEntry } from "@pier/shared/protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { clip } from "../runtime/oarAdapter.ts";
import { addUp, contextOfRuns, fullLength, inputParts, readTranscriptStart } from "./contextParts.ts";
import { rememberPerFile } from "./perFile.ts";
import { transcriptFile } from "./transcripts.ts";

const at = "2026-12-13T10:00:00.000Z";
const line = (text: string): string => `${JSON.stringify({ at, kind: "text", text })}\n`;

describe("inputParts", () => {
  it("counts each of Pier's blocks in its part and the rest as other", () => {
    const memory = '<memory-index file="MEMORY.md">\n# MEMORY\n- a\n</memory-index>';
    const guide = '<channel-guide channel="#dev">\nrules\n</channel-guide>';
    const task = '<pier-task ref="T-1">\nbrief\n</pier-task>';
    const messages = '<pier-messages conversation="T-1">\n[1] @a\n  │ hi\n</pier-messages>';
    const input = [memory, "<pier-version>\nv1\n</pier-version>", guide, task, "Woken by: your Task.", messages].join("\n\n");
    expect(inputParts(input)).toEqual({
      memory: memory.length,
      release: "<pier-version>\nv1\n</pier-version>".length,
      guide: guide.length,
      task: task.length,
      other: "Woken by: your Task.".length,
      messages: messages.length,
    });
  });

  it("is not closed early by a tag quoted inside a message, and an unknown block counts as other", () => {
    const messages = '<pier-messages conversation="#a">\n  │ see <memory-index> here\n</pier-messages>';
    expect(inputParts(`${messages}\n<pier-x>\nnew\n</pier-x>`)).toEqual({ messages: messages.length, other: "<pier-x>\nnew\n</pier-x>".length });
  });

  it("gives a block that is never closed the rest of the input", () => {
    expect(inputParts("hello\n<pier-messages a=1>\nnever closed")).toEqual({ other: 5, messages: "<pier-messages a=1>\nnever closed".length });
  });
});

describe("addUp", () => {
  it("adds the parts of inputs, tools by tool, text and reasoning at their full length", () => {
    const long = "x".repeat(RUN_LOG_LIMITS.textLength + 500);
    expect(fullLength(clip(long))).toBe(long.length);
    const entries: RunLogEntry[] = [
      { at, kind: "input", text: "…", parts: { memory: 100, messages: 20 } },
      { at, kind: "input", text: clip(long) },
      { at, kind: "input", text: "…", parts: { messages: 5 } },
      { at, kind: "tool", tool: "Bash", output: "abc" },
      { at, kind: "tool", tool: "Read", output: clip(long) },
      { at, kind: "tool", tool: "Bash" },
      { at, kind: "text", text: "done" },
      { at, kind: "reasoning", text: "hmm" },
      { at, kind: "compacted" },
      { at, sub_agent: "explore", kind: "tool", tool: "Grep", output: "12345" },
      { at, kind: "turn_ended", outcome: "ok" },
    ];
    expect(addUp(entries, false)).toEqual({
      input: { memory: 100, messages: 25, unsplit: long.length },
      tool_output: [
        { tool: "Read", calls: 1, chars: long.length },
        { tool: "Bash", calls: 2, chars: 3 },
      ],
      text: 4,
      reasoning: 3,
      sub_agents: 5,
      compactions: 1,
      partial: false,
    });
  });
});

describe("reading transcripts", () => {
  let home: string;
  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "pier-context-"));
  });
  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  it("reads only the first bytes and says so, without the line the limit cut", async () => {
    const run = "5e000000-0000-4000-8000-000000000001";
    const lines = [{ at, kind: "text", text: "a".repeat(10) }, { at, kind: "text", text: "b".repeat(10) }].map((entry) => JSON.stringify(entry));
    await writeFile(join(home, "x.jsonl"), `${lines.join("\n")}\n`);
    const whole = await readTranscriptStart(join(home, "x.jsonl"));
    expect(whole).toEqual({ entries: [expect.objectContaining({ text: "a".repeat(10) }), expect.objectContaining({ text: "b".repeat(10) })], partial: false });
    const start = await readTranscriptStart(join(home, "x.jsonl"), (lines[0]?.length ?? 0) + 5);
    expect(start).toEqual({ entries: [expect.objectContaining({ text: "a".repeat(10) })], partial: true });
    expect(await readTranscriptStart(join(home, "none.jsonl"))).toBeUndefined();

    await mkdir(join(home, "transcripts"));
    await writeFile(transcriptFile(home, run), `${lines.join("\n")}\n`);
    const other = "5e000000-0000-4000-8000-000000000002";
    expect(await contextOfRuns(home, [run, other])).toEqual([{ run_id: run, parts: expect.objectContaining({ text: 20, partial: false }) }]);
  });

  it("adds a transcript up again only when its size or time changed", async () => {
    const run = "5e000000-0000-4000-8000-000000000001";
    const file = transcriptFile(home, run);
    await mkdir(join(home, "transcripts"));
    await writeFile(file, line("a".repeat(10)));
    await utimes(file, new Date(at), new Date(at));
    const remembered = rememberPerFile<RunContextPartsDto | undefined>();
    const text = async (): Promise<number | undefined> => (await contextOfRuns(home, [run], remembered))[0]?.parts.text;
    expect(await text()).toBe(10);

    // The same size and time, with a text one shorter: a line's end takes two characters in the file.
    await writeFile(file, line(`\n${"b".repeat(8)}`));
    await utimes(file, new Date(at), new Date(at));
    expect(await text()).toBe(10);
    await appendFile(file, line("cc"));
    expect(await text()).toBe(11);
    await rm(file);
    expect(await text()).toBeUndefined();
  });
});
