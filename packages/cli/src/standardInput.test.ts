import { spawn } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

const cli = fileURLToPath(new URL("./pier.ts", import.meta.url));
const RUN = "5e000000-0000-4000-8000-00000000000a";
const TEXT = "Yes, merge it.\n\n- after the checks";

/** Each command that takes a text, given `-` for it, and the field of its request the text belongs in. */
const COMMANDS: readonly (readonly [args: readonly string[], field: string])[] = [
  [["send", "#general", "-"], "content"],
  [["send", "T-7", "--force", "-"], "content"],
  [["task", "answer", "T-7", "-"], "answer"],
  [["task", "approve", "T-7", "-"], "note"],
  [["task", "decline", "T-7", "-"], "note"],
  [["task", "done", "T-7", "-"], "result"],
  [["task", "reopen", "T-7", "-"], "note"],
  [["task", "update", "T-7", "--status", "done", "--result", "-"], "result"],
  [["task", "block", "T-7", "--reason", "-"], "waiting_note"],
  [["doc", "comment", "D-7", "-"], "body"],
  [["wake", "--in", "10m", "-"], "reason"],
  [["bg", "check", "--wake", "-", "--", "pnpm", "check", "-"], "wake"],
  [["runs", "ask", RUN, "-"], "question"],
  [["agents", "describe", "@keel", "-"], "description"],
  [["agents", "create", "keel", "--runtime", "codex", "--in", "#general:12", "--reason", "-"], "reason"],
  [["agents", "set", "@keel", "--model", "default", "--task", "T-7", "--reason", "-"], "waiting_note"],
  [["runners", "resume", "mini", "--task", "T-7", "--reason", "-"], "waiting_note"],
];

const asking = (reason: string): string[] => ["task", "block", "T-7", "--reason", reason, "--question", "Send it?", "--detail", "-", "--option", "Yes", "--option", "No"];

describe("- alone where a command takes a text (T-2453)", () => {
  const directory = mkdtempSync(join(tmpdir(), "pier-dash-"));
  /** What the server was asked, by the token of the command that asked it. It refuses everything: only the request matters here. */
  const asked = new Map<string, Record<string, unknown>[]>();
  const server = createServer((request, response) => {
    let text = "";
    request.on("data", (chunk: Buffer) => (text += chunk.toString("utf8")));
    request.on("end", () => {
      const caller = (request.headers.authorization ?? "").replace("Bearer ", "");
      asked.set(caller, [...(asked.get(caller) ?? []), JSON.parse(text) as Record<string, unknown>]);
      response.writeHead(400, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { code: "INVALID_REQUEST", message: "Recorded." } }));
    });
  });
  beforeAll(() => new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve)));
  afterAll(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    rmSync(directory, { recursive: true, force: true });
  });

  let started = 0;
  /** Runs `pier` with this on standard input, as a process of its own. */
  const pier = (args: readonly string[], input: string) =>
    new Promise<{ code: number | null; stderr: string; asked: Record<string, unknown>[] }>((resolve, reject) => {
      const caller = `caller-${(started += 1)}`;
      mkdirSync(join(directory, caller));
      writeFileSync(join(directory, caller, "authorization"), `Authorization: Bearer ${caller}\n`);
      const env = { PATH: process.env.PATH, PIER_PROXY_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, PIER_RUN_ID: RUN, PIER_STATE_DIR: join(directory, caller) };
      const child = spawn(process.execPath, [cli, ...args], { env, stdio: ["pipe", "ignore", "pipe"] });
      let stderr = "";
      child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
      child.on("error", reject);
      child.on("close", (code) => resolve({ code, stderr, asked: asked.get(caller) ?? [] }));
      child.stdin.end(input);
    });

  it.each(COMMANDS)("pier %j sends what is on standard input, and nothing when that is empty", async (args, field) => {
    const [given, empty] = await Promise.all([pier(args, `${TEXT}\n`), pier(args, "\n")]);
    expect(given.stderr).toContain("Recorded.");
    expect(given.asked).toEqual([expect.objectContaining({ [field]: TEXT })]);
    expect(empty).toMatchObject({ code: 2, asked: [] });
    expect(empty.stderr).toMatch(/^pier: - takes .+ from standard input, and there is nothing on it\. Nothing was done\./);
  });

  it("reads the detail of a question too, but one text only", async () => {
    const [detail, twice] = await Promise.all([pier(asking("Send this?"), `${TEXT}\n`), pier(asking("-"), `${TEXT}\n`)]);
    expect(detail.asked).toEqual([expect.objectContaining({ waiting_questions: [expect.objectContaining({ detail: TEXT })] })]);
    expect(twice).toMatchObject({ code: 2, asked: [] });
  });

  it("leaves a dash that is only part of the text", async () => {
    const [words, item] = await Promise.all([pier(["send", "#general", "a", "-", "b"], "not this"), pier(["send", "#general", "--", "- item"], "not this")]);
    expect(words.asked).toEqual([{ content: "a - b" }]);
    expect(item.asked).toEqual([{ content: "- item" }]);
  });
});
