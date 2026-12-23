import { describe, expect, it } from "vitest";

import { DEBUG_REPORT_PATH, type DebugReport, type ServerDebugReport } from "@pier/shared/protocol";

import type { LocalRequest, ProxyAnswer } from "../proxy/runProxy.ts";
import { DEBUG_LOG_LIMITS, DebugLog } from "./debugLog.ts";
import { answerDebugReport, withinLimit } from "./debugReport.ts";

const RUN = "11111111-1111-4111-8111-111111111111";
const AT = new Date("2026-12-07T12:00:00.000Z");

const serverPart: ServerDebugReport = {
  agent: "@scout",
  at: AT.toISOString(),
  current_run: null,
  runs: [],
  wakes: [],
  traces: [],
  about: null,
};

function request(body: unknown, answer: ProxyAnswer, asked: unknown[] = []): LocalRequest {
  return {
    runId: RUN,
    path: "/local/debug/report",
    body,
    asRun: async (method, path, content) => {
      asked.push({ method, path, content });
      return answer;
    },
  };
}

const ok = (part: ServerDebugReport = serverPart): ProxyAnswer => ({ status: 200, body: JSON.stringify(part) });

function options(log = new DebugLog(() => AT)) {
  return {
    log,
    daemonVersion: "1.2.3",
    serverUrl: "https://pier-someone.example.dev",
    now: () => AT,
    serverVersion: async () => ({ product: "pier", api_majors: [1], version: "1.4.0", commit: "abc1234", built_at: "2026-12-07T10:00:00Z", secret: "x" }),
    sessionOf: () => "22222222-2222-4222-8222-222222222222",
  };
}

describe("answerDebugReport", () => {
  it("tells every agent here that the sandbox of its Runs is open, after what went wrong in its own (T-1604)", async () => {
    const log = new DebugLog(() => AT);
    log.noteRun(RUN, { handle: "scout", runtime: "claude" });
    log.recordSandboxOpen();
    log.record(RUN, "start_failed");
    const report = JSON.parse((await answerDebugReport(request({}, ok()), options(log))).body as string) as DebugReport;
    expect(report.errors.map((error) => error.code)).toEqual(["start_failed", "sandbox_open"]);
    expect(log.errorsOf("ada").map((error) => error.code)).toEqual(["sandbox_open"]);
  });

  it("adds versions and the daemon's codes to the server's part", async () => {
    const log = new DebugLog(() => AT);
    log.noteRun(RUN, { handle: "scout", runtime: "claude" });
    log.record(RUN, "delivery_failed");
    log.record(RUN, "UNSEEN_MESSAGES");
    log.record(RUN, "Could not answer the board's question");
    log.record("33333333-3333-4333-8333-333333333333", "quota");
    const asked: unknown[] = [];
    const answer = await answerDebugReport(request({ about: "T-12" }, ok(), asked), options(log));

    expect(answer.status).toBe(200);
    expect(asked).toEqual([{ method: "POST", path: DEBUG_REPORT_PATH, content: { about: "T-12" } }]);
    const report = JSON.parse(answer.body) as DebugReport;
    expect(report).toEqual({
      format: "pier-debug-report",
      format_version: 1,
      generated_at: AT.toISOString(),
      versions: {
        server: { version: "1.4.0", commit: "abc1234", built_at: "2026-12-07T10:00:00.000Z", api_majors: [1] },
        daemon: "1.2.3",
        node: process.version,
        runtime: "claude",
      },
      // The Run's conversation is private, so its session is not named.
      runtime_session: null,
      errors: [
        { code: "other", at: AT.toISOString(), count: 1 },
        { code: "UNSEEN_MESSAGES", at: AT.toISOString(), count: 1 },
        { code: "delivery_failed", at: AT.toISOString(), count: 1 },
      ],
      server_part: "ok",
      truncated: false,
      ...serverPart,
      at: undefined,
    });
  });

  it("names the runtime session of a Run in a public conversation", async () => {
    const part = { ...serverPart, current_run: { id: RUN, conversation: "#dev", status: "running", runtime: "claude", model: null, session_start: "fresh", wake_depth: 0, started_at: AT.toISOString(), ended_at: null, failure: null } };
    const report = JSON.parse((await answerDebugReport(request({}, ok(part)), options())).body) as DebugReport;
    expect(report.runtime_session).toBe("22222222-2222-4222-8222-222222222222");
  });

  it("still reports what the daemon knows when the server cannot give its part", async () => {
    const unreachable = { status: 502, body: JSON.stringify({ error: { code: "SERVER_UNREACHABLE", message: "The Pier server at https://x cannot be reached." } }) };
    const older = { status: 404, body: "404 Not Found" };
    const first = JSON.parse((await answerDebugReport(request({}, unreachable), { ...options(), serverVersion: () => Promise.reject(new Error("down")) })).body) as DebugReport;
    const second = JSON.parse((await answerDebugReport(request({}, older), options())).body) as DebugReport;
    expect(first).toMatchObject({ server_part: "server_unreachable", versions: { server: null, daemon: "1.2.3" }, errors: [] });
    expect(first.runs).toBeUndefined();
    expect(second.server_part).toBe("http_404");
  });

  it("takes no words of the agent's, and does not echo them", async () => {
    const said = "we tell the others only after the board meets on thursday";
    const asked: unknown[] = [];
    const answer = await answerDebugReport(request({ description: said }, ok(), asked), options());
    expect(answer.status).toBe(400);
    expect(answer.body).not.toContain("thursday");
    expect(asked).toEqual([]);
  });

  it("gives back the server's refusal of what the agent asked about", async () => {
    const refusal = { status: 404, body: JSON.stringify({ error: { code: "TASK_NOT_FOUND", message: "Task T-99 was not found" } }) };
    expect(await answerDebugReport(request({ about: "T-99" }, refusal), options())).toEqual(refusal);
  });
});

describe("withinLimit", () => {
  it("leaves out the last records of the longest list until the report fits", () => {
    const trace = { at: AT.toISOString(), step: "waiting" as const, reason: "busy" as const, conversation: "private", run: null, delivery_seq: null, turn_seq: null };
    const report: DebugReport = {
      format: "pier-debug-report",
      format_version: 1,
      generated_at: AT.toISOString(),
      versions: { server: null, daemon: "1", node: "v24.0.0", runtime: "claude" },
      runtime_session: null,
      errors: [{ code: "quota", at: AT.toISOString(), count: 1 }],
      server_part: "ok",
      truncated: false,
      traces: Array.from({ length: 100 }, (_, index) => ({ ...trace, at: new Date(AT.getTime() - index * 1000).toISOString() })),
    };
    const text = withinLimit(report, 4_000);
    const kept = JSON.parse(text) as DebugReport;
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(4_000);
    expect(kept.truncated).toBe(true);
    expect(kept.traces?.[0]).toEqual(report.traces?.[0]);
    expect(kept.errors).toHaveLength(1);
    expect(JSON.parse(withinLimit(report)) as DebugReport).toEqual(report);
  });
});

describe("DebugLog", () => {
  it("keeps the latest codes of each agent, and counts a code that comes again straight after itself", () => {
    let clock = AT.getTime();
    const log = new DebugLog(() => new Date(clock));
    log.noteRun(RUN, { handle: "scout", runtime: "claude" });
    log.record(RUN, "quota");
    for (let index = 0; index < DEBUG_LOG_LIMITS.errorsPerAgent + 6; index += 1) {
      clock += 1_000;
      log.record(RUN, index % 2 === 0 ? "delivery_failed" : "UNSEEN_MESSAGES");
    }
    clock += 1_000;
    log.record(RUN, "UNSEEN_MESSAGES");
    const errors = log.errorsOf("scout");
    expect(errors).toHaveLength(DEBUG_LOG_LIMITS.errorsPerAgent);
    expect(errors[0]).toEqual({ code: "UNSEEN_MESSAGES", at: new Date(clock).toISOString(), count: 2 });
    expect(errors.some((entry) => entry.code === "quota")).toBe(false);
    expect(log.errorsOf("pick")).toEqual([]);
  });
});
