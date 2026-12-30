/**
 * What the installed Claude Code really does when an agent goes on on another account (T-2322): run by the daemon's own
 * code against an API of this test's on 127.0.0.1, with a key that is none. Left out where Claude Code is not installed,
 * as in CI; what it is started with is tested there too (claudeHandover.test.ts, oarAdapter.test.ts).
 */

import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { claudeRuntime } from "@botiverse/oar/runtimes/claude";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { RunSession } from "../runs/runSession.ts";
import { changes } from "../testing.ts";
import { onClaudeAccount } from "./claudeAccounts.ts";
import { loadRuntimeDriver } from "./oarAdapter.ts";
import type { RuntimeEvent, RuntimeSession } from "./runtimeSession.ts";

const installed = (await claudeRuntime.installation?.({ env: {} }))?.kind === "available";

interface Asked {
  readonly path: string;
  readonly headers: string;
  readonly body: string;
}

let home: string;
let api: Server;
let asked: Asked[];
/** What the API answers a model request: words, a command to run, or that the request is no good. */
type Answer = { readonly say: string } | { readonly run: string } | { readonly refuse: true };
let answers: (body: string) => Answer | Promise<Answer>;
const open: RuntimeSession[] = [];
beforeEach(async () => {
  // Claude Code compares paths as they are spelled, and macOS names this one through a link.
  home = await realpath(await mkdtemp(join(tmpdir(), "pier-claude-cli-")));
  await mkdir(join(home, "work"));
  for (const name of ["team-1", "team-2"]) await mkdir(join(home, "runtimes", "claude", name), { recursive: true });
  asked = [];
  answers = () => ({ say: "ok" });
  api = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", async () => {
      const path = request.url ?? "";
      const body = Buffer.concat(chunks).toString("utf8");
      asked.push({ path, headers: JSON.stringify(request.headers), body });
      if (!path.includes("/messages") || path.includes("count_tokens")) {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(path.includes("count_tokens") ? '{"input_tokens":10}' : '{"data":[]}');
        return;
      }
      const answer = await answers(body);
      if ("refuse" in answer) {
        response.writeHead(400, { "content-type": "application/json" });
        response.end('{"type":"error","error":{"type":"invalid_request_error","message":"Refused by the test."}}');
        return;
      }
      const says = "say" in answer;
      const message = { id: `msg_${asked.length}`, type: "message", role: "assistant", model: "claude-haiku-5-5", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } };
      const events = [
        { type: "message_start", message },
        { type: "content_block_start", index: 0, content_block: says ? { type: "text", text: "" } : { type: "tool_use", id: `toolu_${asked.length}`, name: "Bash", input: {} } },
        { type: "content_block_delta", index: 0, delta: says ? { type: "text_delta", text: answer.say } : { type: "input_json_delta", partial_json: JSON.stringify({ command: answer.run, description: "Runs it" }) } },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: says ? "end_turn" : "tool_use", stop_sequence: null }, usage: { output_tokens: 1 } },
        { type: "message_stop" },
      ];
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""));
    });
  });
  await new Promise<void>((resolve) => api.listen(0, "127.0.0.1", resolve));
});
afterEach(async () => {
  for (const session of open.splice(0)) await session.dispose();
  api.closeAllConnections();
  await new Promise((resolve) => api.close(resolve));
  await rm(home, { recursive: true, force: true, maxRetries: 5 });
});

const environment = () => ({
  ...Object.fromEntries(Object.keys(process.env).filter((key) => /^(?:ANTHROPIC|CLAUDE)/u.test(key)).map((key) => [key, null])),
  HOME: home,
  // On macOS Claude Code names its keychain entry after this folder: without one it would look up the user's own sign-in.
  CLAUDE_CONFIG_DIR: join(home, "runtimes", "claude", "team-1"),
  ANTHROPIC_API_KEY: "sk-ant-not-a-key",
  ANTHROPIC_BASE_URL: `http://127.0.0.1:${(api.address() as AddressInfo).port}`,
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
});

const PEOPLE: Record<string, string> = { "team-1": "bob", "team-2": "alice" };
const account = (name: string) => ({ name, who: PEOPLE[name] ?? "" });

/** One turn on an account, in a session begun there or brought from another; the id it has, and what was asked of the API for it. */
async function turnOn(name: string, text: string, from?: { readonly id: string; readonly name: string }): Promise<{ id: string; requests: Asked[] }> {
  const claude = await loadRuntimeDriver("claude", home);
  // Nobody is signed in to these folders: who would be is the one thing made up here.
  const driver = onClaudeAccount({ ...claude, signedIn: async ({ env }) => ({ ok: true, who: PEOPLE[String(env.CLAUDE_CONFIG_DIR).split("/").at(-1) ?? ""] ?? "" }) }, home, account(name));
  const events: RuntimeEvent[] = [];
  const reported = changes();
  const before = asked.length;
  const session = await driver.open(
    { cwd: join(home, "work"), env: environment(), systemPrompt: "Answer briefly.", model: "haiku", ...(from === undefined ? {} : { resume: from.id, resumeAccount: account(from.name) }) },
    (event) => {
      events.push(event);
      reported.notify();
    },
  );
  open.push(session);
  expect((await session.prompt(text)).accepted).toBe(true);
  await reported.until(() => events.some((event) => event.kind === "turn_ended" || event.kind === "exited"));
  expect(events.find((event) => event.kind === "turn_ended")).toMatchObject({ outcome: { kind: "completed" } });
  const { id } = session;
  await session.dispose();
  return { id, requests: asked.slice(before).filter(({ path }) => path.includes("/messages")) };
}

describe.runIf(installed)("the installed Claude Code, going on with a session of another account (T-2322)", () => {
  it("sends the whole conversation under a new id, there and back again", async () => {
    const first = await turnOn("team-1", "Remember this word: heron.");
    // The check finds an id where there is one.
    expect(first.requests.some(({ headers }) => headers.includes(first.id))).toBe(true);
    expect(first.requests.some(({ body }) => JSON.stringify((JSON.parse(body) as { metadata?: unknown }).metadata ?? null).includes(first.id))).toBe(true);
    const [project] = await readdir(join(home, "runtimes", "claude", "team-1", "projects"));
    const original = join(home, "runtimes", "claude", "team-1", "projects", project ?? "", `${first.id}.jsonl`);
    const kept = await readFile(original, "utf8");

    const second = await turnOn("team-2", "And this one: otter.", { id: first.id, name: "team-1" });
    const third = await turnOn("team-1", "Which words?", { id: second.id, name: "team-2" });

    expect(new Set([first.id, second.id, third.id]).size).toBe(3);
    for (const [{ id, requests }, old, words] of [[second, [first.id], ["heron", "otter"]], [third, [first.id, second.id], ["heron", "otter", "Which words?"]]] as const) {
      expect(requests.length).toBeGreaterThan(0);
      expect(requests.some(({ headers }) => headers.includes(id))).toBe(true);
      expect(requests.some(({ body }) => words.every((word) => body.includes(word)))).toBe(true);
      // Nowhere, with an API key. With a subscription, which this cannot have, the conversation names them (claudeHandover.ts).
      for (const { headers, body } of requests) for (const each of old) expect(`${headers}${body}`).not.toContain(each);
    }
    expect(await readFile(original, "utf8")).toBe(kept);
  }, 90_000);
});

/** The tenth fails while the eleventh waits for it in Claude Code; says whether what the eleventh asks for was done. */
async function eleventhDone(endsWithFailedTurn: boolean): Promise<boolean> {
  const done = join(home, "work", `done-${endsWithFailedTurn}`);
  const queued = Promise.withResolvers<void>();
  answers = async (body) => {
    await queued.promise;
    if (!body.includes("the eleventh")) return { refuse: true };
    // As long as a model takes to begin to answer, at the least.
    await sleep(300);
    return body.includes("tool_result") ? { say: "done" } : { run: `touch '${done}'` };
  };
  const ended = Promise.withResolvers<void>();
  const session = new RunSession({
    driver: await loadRuntimeDriver("claude", home),
    cwd: join(home, "work"),
    env: environment(),
    systemPrompt: "Answer briefly.",
    model: "haiku",
    endsWithFailedTurn,
    onEvent: (event) => {
      if (event.kind === "turn_ended" && event.outcome.kind === "failed") ended.resolve();
    },
  });
  try {
    await session.deliver({ text: "the tenth", urgent: true, deliverySeq: 1 });
    await vi.waitFor(() => expect(asked.some(({ body }) => body.includes("the tenth"))).toBe(true), 20_000);
    expect(await session.deliver({ text: "the eleventh", urgent: true, deliverySeq: 2 })).toBe("added_to_turn");
    queued.resolve();
    await ended.promise;
    await sleep(4_000);
    return existsSync(done);
  } finally {
    await session.close();
  }
}

describe.runIf(installed)("the installed Claude Code, with a message in its own queue when a turn fails (T-2322)", () => {
  it("does nothing of it where the failed turn is the Run's last, and does it where it is not", async () => {
    expect(await eleventhDone(true)).toBe(false);
    // The check sees it done where nothing stops it.
    expect(await eleventhDone(false)).toBe(true);
  }, 90_000);
});
