import { expect, it } from "vitest";
import { flyAuthorization, parseEntries, report, requestLines, uncovered } from "../packages/server/scripts/request-log.ts";

const line = (fields: object) => JSON.stringify({
  event: "rejected", commit: "0123456789ab", method: "POST", route: "/api/conversations/:target/messages", status: 409,
  code: "UNSEEN_MESSAGES", caller: "agent", duration_ms: 5, query_count: 3, query_ms: 2, ...fields,
});

it("reads `fly logs --json` output and the logs API's pages alike, keeping only refusal and failure lines", () => {
  const cli = [
    { timestamp: "2026-12-12T01:00:00Z", message: line({}), meta: { Event: { Provider: "app" } } },
    { timestamp: "2026-12-12T01:00:01Z", message: '{"event":"slow_request","method":"GET","route":"/api/inbox","status":200}' },
    { timestamp: "2026-12-12T01:00:02Z", message: "GET /api/tasks/T-1 failed: Error: something with { braces }" },
  ].map((entry) => JSON.stringify(entry, null, 4)).join("\n");
  const api = JSON.stringify({ data: [{ id: "x", attributes: { timestamp: "2026-12-12T02:00:00Z", message: line({ code: "TASK_NOT_FOUND", status: 404, route: "/api/tasks/:ref", method: "GET" }) } }], meta: { next_token: "1" } });
  const entries = [...parseEntries(cli), ...parseEntries(api)];
  expect(entries).toHaveLength(4);
  expect(requestLines(entries).map((l) => l.code)).toEqual(["UNSEEN_MESSAGES", "TASK_NOT_FOUND"]);
});

const at = (hour: number, message: string) => ({ timestamp: `2026-12-12T${String(hour).padStart(2, "0")}:10:00Z`, message });

it("counts agents' walls apart from expected gates, failures by SQLSTATE, and names the stretches with no log at all", () => {
  const entries = [
    at(0, line({})),
    at(1, line({ code: "TASK_NOT_FOUND", status: 404, route: "/api/tasks/:ref", method: "GET" })),
    at(1, line({ code: "TASK_NOT_FOUND", status: 404, route: "/api/tasks/:ref", method: "GET" })),
    at(1, line({ code: "NOT_FOUND", status: 404, route: "not_found", method: "GET", caller: "person" })),
    at(6, line({ event: "failed", code: "INTERNAL", status: 500, sqlstate: "23505", constraint: "messages_pkey", caller: "agent" })),
  ];
  const window = { since: new Date("2026-12-12T00:00:00Z"), until: new Date("2026-12-12T08:00:00Z") };
  expect(uncovered(entries, window, 2)).toEqual([["2026-12-12T01:10:00.000Z", "2026-12-12T06:10:00.000Z"]]);
  const text = report(entries, window);
  expect(text).toContain("Refused: 4 (agent 3: expected gates 1, walls 2). Failed (5xx): 1.");
  expect(text).toContain("| TASK_NOT_FOUND | 2 |");
  expect(text).toContain("| GET /api/tasks/:ref · TASK_NOT_FOUND | 2 |");
  expect(text).toContain("| POST /api/conversations/:target/messages · UNSEEN_MESSAGES | 1 |");
  expect(text).toContain("## People refused, by route and code (top 20)\n| route · code | count |\n|---|---:|\n| GET not_found · NOT_FOUND | 1 |\n\n");
  expect(text).toContain("| person | 1 |");
  expect(text).toContain("| POST /api/conversations/:target/messages · INTERNAL · 23505 (messages_pkey) | 1 |");
  expect(text).toContain("| 0123456789ab | 4 | 1 |");
  expect(text).toContain("2026-12-12T01:10:00.000Z – 2026-12-12T06:10:00.000Z");
});

it("keeps a Fly token's own scheme and adds one only to a bare token", () => {
  expect(flyAuthorization("FlyV1 fm2_abc,fm2_def")).toBe("FlyV1 fm2_abc,fm2_def");
  expect(flyAuthorization("fm2_abc\n")).toBe("FlyV1 fm2_abc");
  expect(flyAuthorization("oldPersonalToken")).toBe("Bearer oldPersonalToken");
});
