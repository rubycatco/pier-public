/**
 * What a Run's sessions were given and what came back, in characters, for the conversation's usage details
 * (`run:context_request`, T-586). Inputs are split where they are written down, while they are whole
 * (`inputParts`); the transcript keeps a long text cut short, with a note of how much it left out, so its
 * full length is known again when the transcript is added up (`addUpTranscript`).
 */

import { open } from "node:fs/promises";

import { RUN_CONTEXT_LIMITS, type ContextInputPart, type RunContextPartsDto, type RunLogEntry } from "@pier/shared/protocol";

import { rememberPerFile, type PerFile } from "./perFile.ts";
import { transcriptFile } from "./transcripts.ts";

/** Pier's blocks at the top level of an input, by the part they count in. Anything else is `other`. */
const PART_OF_BLOCK: Readonly<Record<string, ContextInputPart>> = {
  "memory-index": "memory",
  "memory-update": "memory",
  "memory-reminder": "memory",
  "memory-tidy": "memory",
  "pier-version": "release",
  "pier-version-update": "release",
  "channel-guide": "guide",
  "channel-guide-update": "guide",
  "pier-task": "task",
  "pier-doc": "doc",
  "pier-messages": "messages",
  "pier-event": "messages",
};

const BLOCK_START = /^<([a-z]+(?:-[a-z]+)+)(?:\s[^>\n]*)?>/gm;

/**
 * The characters of an input by part. A block runs from its opening tag at the start of a line to its closing tag;
 * what quoted text holds cannot close it, as Pier escapes its tags there.
 */
export function inputParts(text: string): Partial<Record<ContextInputPart, number>> {
  const parts: Partial<Record<ContextInputPart, number>> = {};
  const add = (part: ContextInputPart, chars: number): void => {
    if (chars > 0) parts[part] = (parts[part] ?? 0) + chars;
  };
  let at = 0;
  for (const match of text.matchAll(BLOCK_START)) {
    const name = match[1] ?? "";
    const part = PART_OF_BLOCK[name];
    if (part === undefined || match.index < at) continue;
    const close = `</${name}>`;
    const closedAt = text.indexOf(close, match.index + match[0].length);
    const end = closedAt === -1 ? text.length : closedAt + close.length;
    add("other", text.slice(at, match.index).trim().length);
    add(part, end - match.index);
    at = end;
  }
  add("other", text.slice(at).trim().length);
  return parts;
}

const LEFT_OUT = /\n… \((\d+) more characters\)$/;

/** The length a text had before the transcript cut it (`clip`). */
export function fullLength(text: string): number {
  const cut = LEFT_OUT.exec(text);
  return cut === null ? text.length : text.length - cut[0].length + Number(cut[1]);
}

/** Adds up the entries of a transcript. `partial`: they are only its first part. */
export function addUp(entries: Iterable<RunLogEntry>, partial: boolean): RunContextPartsDto {
  const input: Partial<Record<ContextInputPart, number>> = {};
  const tools = new Map<string, { calls: number; chars: number }>();
  let [text, reasoning, subAgents, compactions] = [0, 0, 0, 0];
  for (const entry of entries) {
    if (entry.sub_agent !== undefined) {
      if (entry.kind === "input" || entry.kind === "text" || entry.kind === "reasoning") subAgents += fullLength(entry.text);
      else if (entry.kind === "tool") subAgents += fullLength(entry.output ?? "");
      continue;
    }
    switch (entry.kind) {
      case "input": {
        const parts = entry.parts ?? { unsplit: fullLength(entry.text) };
        for (const [part, chars] of Object.entries(parts) as [ContextInputPart, number][]) input[part] = (input[part] ?? 0) + chars;
        break;
      }
      case "tool": {
        const tool = tools.get(entry.tool) ?? { calls: 0, chars: 0 };
        tool.calls += 1;
        tool.chars += fullLength(entry.output ?? "");
        tools.set(entry.tool, tool);
        break;
      }
      case "text":
        text += fullLength(entry.text);
        break;
      case "reasoning":
        reasoning += fullLength(entry.text);
        break;
      case "compacted":
        compactions += 1;
        break;
      default:
        break;
    }
  }
  const byTool = [...tools].map(([tool, { calls, chars }]) => ({ tool, calls, chars })).toSorted((a, b) => b.chars - a.chars);
  const listed = byTool.slice(0, RUN_CONTEXT_LIMITS.tools);
  const rest = byTool.slice(RUN_CONTEXT_LIMITS.tools);
  if (rest.length > 0) {
    listed.push({ tool: `${rest.length} other tools`, calls: rest.reduce((sum, t) => sum + t.calls, 0), chars: rest.reduce((sum, t) => sum + t.chars, 0) });
  }
  return { input, tool_output: listed, text, reasoning, sub_agents: subAgents, compactions, partial };
}

/** The first `bytes` of a transcript file as its entries; undefined when there is no such file. */
export async function readTranscriptStart(file: string, bytes: number = RUN_CONTEXT_LIMITS.bytesPerRun): Promise<{ entries: RunLogEntry[]; partial: boolean } | undefined> {
  const handle = await open(file, "r").catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  });
  if (handle === undefined) return undefined;
  try {
    const { size } = await handle.stat();
    const buffer = Buffer.alloc(Math.min(size, bytes));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const text = buffer.subarray(0, bytesRead).toString("utf8");
    const partial = size > bytesRead;
    // A line cut by the limit, or by a daemon that died writing it, is no entry.
    const lines = text.split("\n");
    if (partial || !text.endsWith("\n")) lines.pop();
    const entries = lines.flatMap((line): RunLogEntry[] => {
      if (line === "") return [];
      try {
        return [JSON.parse(line) as RunLogEntry];
      } catch {
        return [];
      }
    });
    return { entries, partial };
  } finally {
    await handle.close();
  }
}

const partsOf = (file: string, remembered: PerFile<RunContextPartsDto | undefined>): Promise<RunContextPartsDto | undefined> =>
  remembered.of(file, async () => {
    const read = await readTranscriptStart(file);
    return read === undefined ? undefined : addUp(read.entries, read.partial);
  });

/**
 * The parts of each Run this machine kept a transcript of, one transcript at a time. With the same `remembered`,
 * a transcript that did not change since is not read again.
 */
export async function contextOfRuns(
  pierHome: string,
  runIds: readonly string[],
  remembered: PerFile<RunContextPartsDto | undefined> = rememberPerFile(),
): Promise<{ readonly run_id: string; readonly parts: RunContextPartsDto }[]> {
  const found: { run_id: string; parts: RunContextPartsDto }[] = [];
  for (const runId of runIds.slice(0, RUN_CONTEXT_LIMITS.runs)) {
    const parts = await partsOf(transcriptFile(pierHome, runId), remembered).catch((error: unknown) => {
      console.error(`Reading the transcript of Run ${runId} failed:`, error);
      return undefined;
    });
    if (parts !== undefined) found.push({ run_id: runId, parts });
  }
  return found;
}
