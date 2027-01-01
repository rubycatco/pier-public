import { describe, expect, it } from "vitest";

import type { ExecCallDto, ExecRequestBody } from "@pier/shared/protocol";

import { UsageError, type Client } from "./api.ts";
import { execCommand, formatExecCalled, formatExecNames, formatExecStopped } from "./exec.ts";

const call = (values: Partial<ExecCallDto> = {}): ExecCallDto => ({
  id: "11111111-2222-4333-8444-555555555555",
  line: "T-42:17",
  names: ["claude-opus-5.6-high", "grok-4.7"],
  computer: "laptop",
  code: { repo: "acme/webapp", commit: "789ec639aa11bb22cc33dd44ee55ff6677889900" },
  not_given: [],
  deadline_at: "2026-12-31T08:30:30.000Z",
  ...values,
});

/** What the command asked of the server, and what it printed. */
async function run(args: string[]): Promise<{ readonly asked: readonly (readonly [string, unknown])[]; readonly printed: string }> {
  const asked: (readonly [string, unknown])[] = [];
  const answer = async (path: string, body?: unknown): Promise<unknown> => {
    asked.push([path, body]);
    if (path === "/api/execs/stop") return { line: "T-42:17", stopped: 2 };
    return body === undefined ? { names: [{ name: "grok-4.7", runtime: "grok", computers: ["laptop", "mini"] }] } : { exec: call() };
  };
  const client = { get: (path: string) => answer(path), post: answer } as unknown as Client;
  let printed = "";
  expect(await execCommand({ client, show: (response, asText) => (printed = asText(response)) }, args)).toBe(0);
  return { asked, printed };
}

const bodyOf = async (args: string[]): Promise<ExecRequestBody> => (await run(args)).asked[0]?.[1] as ExecRequestBody;

describe("pier exec", () => {
  it("takes the names, then what they are to look at", async () => {
    const { asked, printed } = await run(["claude-opus-5.6-high", "grok-4.7", "Is the reconnect right?"]);
    expect(asked).toEqual([["/api/execs", { names: ["claude-opus-5.6-high", "grok-4.7"], ask: "Is the reconnect right?", idempotency_key: expect.stringMatching(/^[0-9a-f-]{36}$/) }]]);
    expect(printed).toContain("Called claude-opus-5.6-high and grok-4.7 on laptop, in T-42:17.");
  });

  it("gives every reference after --with, wherever it stands", async () => {
    const wanted = { names: ["grok-4.7"], ask: "Look.", with: ["T-9:5", "D-12", "#general:12"] };
    expect(await bodyOf(["grok-4.7", "Look.", "--with", "T-9:5", "D-12", "#general:12"])).toMatchObject(wanted);
    expect(await bodyOf(["grok-4.7", "--with", "T-9:5", "D-12", "#general:12", "Look."])).toMatchObject(wanted);
    expect(await bodyOf(["--with=T-9:5", "D-12", "--with", "general:12", "grok-4.7", "Look."])).toMatchObject(wanted);
  });

  it("takes an earlier call to follow, and which code to look at", async () => {
    expect(await bodyOf(["grok-4.7", "Fixed now?", "--follow", "T-42:21", "--repo", "webapp", "--pr", "#81"])).toMatchObject({ follow: "T-42:21", repo: "webapp", pr: 81 });
    expect(await bodyOf(["grok-4.7", "Fixed now?", "--commit", "789ec63"])).toMatchObject({ commit: "789ec63" });
  });

  it("calls them off by the line of the call, and lists the names when given nothing", async () => {
    const stopped = await run(["--stop", "T-42:17"]);
    expect(stopped.asked).toEqual([["/api/execs/stop", { line: "T-42:17" }]]);
    expect(stopped.printed).toBe("Called off T-42:17: 2 executors were still at work. Nothing of it wakes you any more.");
    const listed = await run([]);
    expect(listed.asked).toEqual([["/api/execs", undefined]]);
    expect(listed.printed).toMatch(/^grok-4\.7 +on laptop, mini\n/);
  });

  it.each([
    [["grok-4.7"], "Name the models"],
    [["--with", "D-12"], "Name the models"],
    [["grok-4.7", " "], "Name the models"],
    [["grok-4.7", "is", "the", "reconnect", "right"], 'At most 3 models are called at once, and "grok-4.7 is the reconnect" would be 4'],
    [["grok-4.7", "Look.", "--commit", "789ec63", "--pr", "81"], "not both"],
    [["grok-4.7", "Look.", "--pr", "main"], "--pr takes a pull request number"],
    [["--stop", "T-42:17", "grok-4.7"], "--stop stands alone"],
    [["--stop", "T-42:17", "--with", "D-12"], "--stop stands alone"],
  ])("refuses %j before it asks the server", async (args, why) => {
    const refused = run(args);
    await expect(refused).rejects.toThrow(UsageError);
    await expect(refused).rejects.toThrow(why);
  });
});

describe("the names that a channel's guide gives", () => {
  const named = { guide: { doc: "D-2", version: 7 }, executors: [{ name: "reviewer", model: "claude-opus-5.6-high", with: ["D-12"] }] };

  it("stand beside the full names in what a call says", () => {
    const text = formatExecCalled({ exec: call({ named, not_given: [{ ref: "T-9", reason: "it is long", names: ["claude-opus-5.6-high"] }] }) });
    expect(text).toContain("Called reviewer (claude-opus-5.6-high) and grok-4.7 on laptop, in T-42:17.");
    expect(text).toContain("not given  to reviewer (claude-opus-5.6-high): T-9, as it is long");
  });

  it("are listed first, each with what it stands for, and lines that are not read are told", () => {
    const executors = [{ ...named.executors[0]!, computers: ["laptop", "mini"] }, { name: "old", model: "grok-3", with: [], computers: [] }];
    const text = formatExecNames({ names: [{ name: "grok-4.7", runtime: "grok", computers: ["mini"] }], guide: { doc: "D-2", executors, problems: ['"painter" cannot be read.'] } });
    expect(text.split("\n").slice(0, 7)).toEqual([
      "Named in D-2, the channel's guide:",
      "reviewer  claude-opus-5.6-high --with D-12  on laptop, mini",
      "old       grok-3                            cannot be called now: no computer offers grok-3",
      'NOT READ  "painter" cannot be read.',
      "",
      "By the full names of their models:",
      "",
    ]);
    expect(text).toContain("\ngrok-4.7  on mini\n");
  });
});

describe("what a call says", () => {
  it("says what they look at, and what they do not see", () => {
    const code = { repo: "acme/webapp", commit: "789ec639aa11bb22cc33dd44ee55ff6677889900", prior_commit: "1234567890abcdef1234567890abcdef12345678", pr_number: 81, uncommitted: 3 };
    const text = formatExecCalled({ exec: call({ code, not_given: [{ ref: "T-9", reason: "grok may not read what is in #loans", names: ["grok-4.7"] }, { ref: "D-3", reason: "there is none" }] }) });
    expect(text.split("\n")).toEqual([
      "Called claude-opus-5.6-high and grok-4.7 on laptop, in T-42:17.",
      "  code       acme/webapp at 789ec639aa11 (#81), and 1234567890ab from before",
      "  NOT SEEN   3 changed files are not committed. If they matter: pier exec --stop T-42:17, commit, and call again.",
      "  not given  to grok-4.7: T-9, as grok may not read what is in #loans",
      "  not given  D-3, as there is none",
      "  until      2026-12-31 08:30 UTC at the latest",
      "Their reports come together here and wake you: end your turn when you have nothing else to do. pier exec --stop T-42:17 calls it off, and then nothing wakes you.",
    ]);
  });

  it("says so when there is no code, when it was called before, and when nothing was left to stop", () => {
    const text = formatExecCalled({ exec: call({ names: ["grok-4.7"], code: undefined }), replayed: true });
    expect(text).toContain("Called before: grok-4.7 on laptop, in T-42:17.\n  code       none\n");
    expect(text).toContain("The report comes here and wakes you");
    expect(formatExecStopped({ line: "T-42:17", stopped: 0 })).toBe("The call in T-42:17 had ended before. Nothing was stopped.");
    expect(formatExecNames({ names: [] })).toContain("No model can be called now.");
  });
});
