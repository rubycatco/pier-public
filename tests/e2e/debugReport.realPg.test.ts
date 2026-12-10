/**
 * `pier debug report` end to end (T-62): the built `pier` command run by an agent through its daemon's proxy, the
 * daemon's part and the server's. The report is made before anyone knows where it will be posted, so it must
 * already be fit for a public channel: a direct conversation the agent could read leaves no trace in it.
 */

import { existsSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import type { DebugReport } from "../../packages/shared/src/protocol/index.ts";

import { conversations, messages, runs } from "../../packages/server/src/db/schema.ts";
import { eventually, startStack, type Finished, type Stack } from "./stack.ts";

let stack: Stack;
afterEach(async () => {
  await stack.close();
});

/** Plain words, with nothing a pattern could tell from any other text: no address, path, token or name. */
const SECRET = "we will tell the others about the move only after the board meets on thursday";

/** Every string a report may hold. */
const SHAPES: readonly RegExp[] = [
  /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/,
  /^[a-z][a-z0-9_]*$/,
  /^[A-Z][A-Z_]*$/,
  /^v\d+\.\d+\.\d+$/,
  /^pier-debug-report$/,
];

/** A model's name, as the runtime reported it. */
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/@[\]-]{0,79}$/;

function strings(value: unknown, path = ""): [string, string][] {
  if (typeof value === "string") return [[path, value]];
  if (Array.isArray(value)) return value.flatMap((item, index) => strings(item, `${path}[${index}]`));
  if (typeof value === "object" && value !== null) return Object.entries(value).flatMap(([key, item]) => strings(item, `${path}.${key}`));
  return [];
}

describe("pier debug report", () => {
  it("holds versions and the code of a failure in a direct conversation, and nothing that leads back to it", async () => {
    const reports: Finished[] = [];
    const described: Finished[] = [];
    const out = join(await mkdtemp(join(tmpdir(), "pier-report-")), "report.json");
    let turns = 0;
    stack = await startStack({
      agent: async (agent) => {
        turns += 1;
        // What a runtime says when it fails may quote what it was given.
        if (turns === 1) throw new Error(`Could not answer "${SECRET}"`);
        // An agent that repeats what it read as a description is refused, before anything is written.
        described.push(await agent.pier("debug", "report", "--about", `@${stack.workspace.owner.handle}:1`, "-o", out, `It failed on: ${SECRET}`));
        reports.push(await agent.pier("debug", "report", "--about", `@${stack.workspace.owner.handle}:1`));
      },
    });
    const { workspace } = stack;
    await stack.asOwner("send", `@${workspace.agent.handle}`, SECRET);
    const finished = await eventually(async () => reports[0], "the agent's report", 30_000);

    expect(described[0]?.code).toBe(2);
    expect(`${described[0]?.stdout}${described[0]?.stderr}`).not.toContain("thursday");
    expect(existsSync(out)).toBe(false);

    expect(finished.stderr).toBe("");
    expect(finished.code).toBe(0);
    const report = JSON.parse(finished.stdout) as DebugReport;

    expect(report).toMatchObject({
      format: "pier-debug-report",
      format_version: 1,
      versions: { daemon: "test", runtime: "claude", server: { api_majors: [1] } },
      server_part: "ok",
      agent: `@${workspace.agent.handle}`,
      current_run: { id: null, conversation: "private", status: expect.stringMatching(/^(starting|running)$/) },
      runtime_session: null,
      truncated: false,
      about: { kind: "message", ref: "private", sent_by: "human" },
    });
    // The failure is there by its code, as the daemon saw it and as the server recorded it.
    expect(report.errors.length).toBeGreaterThan(0);
    expect(report.runs?.some((run) => run.status === "failed" && run.failure !== null)).toBe(true);

    // Nothing in it leads back to the direct conversation: not its words, not who is in it, not its ids.
    const text = JSON.stringify(report);
    const dmRuns = await stack.database.db.select({ id: runs.id, session: runs.runtimeSessionId }).from(runs);
    const dmMessages = await stack.database.db.select({ id: messages.id, conversation: messages.conversationId }).from(messages);
    const allConversations = await stack.database.db.select({ id: conversations.id }).from(conversations);
    const hidden = [
      SECRET,
      "thursday",
      "board meets",
      workspace.owner.handle,
      workspace.ownerId,
      ...dmRuns.flatMap((run) => [run.id, ...(run.session === null ? [] : [run.session])]),
      ...dmMessages.flatMap((message) => [message.id, message.conversation]),
      ...allConversations.map((conversation) => conversation.id),
    ];
    for (const value of hidden) expect(text, `the report holds ${value}`).not.toContain(value);

    // Each string is of a known shape: times, codes, states, versions. None is free text.
    const odd = strings(report).filter(
      ([path, value]) =>
        path !== ".agent" &&
        path !== ".versions.daemon" &&
        !(path.endsWith(".model") && MODEL.test(value)) &&
        !SHAPES.some((shape) => shape.test(value)),
    );
    expect(odd).toEqual([]);
  }, 60_000);

  it("answers a message the agent cannot see as the command answers any conversation it cannot find", async () => {
    const reports: Finished[] = [];
    stack = await startStack({
      agent: async (agent) => {
        reports.push(await agent.pier("debug", "report", "--about", "#nowhere:3"));
      },
    });
    await stack.asOwner("send", stack.channel, `@${stack.workspace.agent.handle} report please`);
    const finished = await eventually(async () => reports[0], "the agent's report", 30_000);
    expect(finished.code).toBe(1);
    expect(finished.stdout).toBe("");
    expect(finished.stderr).toBe("pier: Conversation #nowhere:3 was not found\n");
  }, 30_000);
});
