import { expect, it } from "vitest";
import { failedLines, flyAuthorization, parseEntries, report, uncovered } from "../packages/server/scripts/request-log.ts";

const line = (fields: object) => JSON.stringify({
  event: "failed", commit: "0123456789ab", method: "POST", route: "/api/conversations/:target/messages", status: 500,
  code: "INTERNAL", caller: "agent", duration_ms: 5, query_count: 3, query_ms: 2, ...fields,
});

it("reads `fly logs --json` output and the logs API's pages alike, keeping only failure lines", () => {
  const cli = [
    { timestamp: "2026-12-12T01:00:00Z", message: line({}), meta: { Event: { Provider: "app" } } },
    { timestamp: "2026-12-12T01:00:01Z", message: '{"event":"slow_request","method":"GET","route":"/api/inbox","status":200}' },
    { timestamp: "2026-12-12T01:00:01Z", message: '{"event":"slow_request","method":"GET","route":"/api/tasks/:ref","status":404}' },
    { timestamp: "2026-12-12T01:00:02Z", message: "GET /api/tasks/T-1 failed: Error: something with { braces }" },
  ].map((entry) => JSON.stringify(entry, null, 4)).join("\n");
  const api = JSON.stringify({ data: [{ id: "x", attributes: { timestamp: "2026-12-12T02:00:00Z", message: line({ code: "SHUTTING_DOWN", status: 503, route: "/api/tasks/:ref", method: "GET" }) } }], meta: { next_token: "1" } });
  const entries = [...parseEntries(cli), ...parseEntries(api)];
  expect(entries).toHaveLength(5);
  expect(failedLines(entries).map((l) => l.code)).toEqual(["INTERNAL", "SHUTTING_DOWN"]);
});

const at = (hour: number, message: string) => ({ timestamp: `2026-12-12T${String(hour).padStart(2, "0")}:10:00Z`, message });

it("counts failures by SQLSTATE and by commit, and names the stretches with no log at all", () => {
  const entries = [
    at(0, line({})),
    at(1, line({ code: null, status: 502, route: "/api/tasks/:ref", method: "GET" })),
    at(1, line({ code: null, status: 502, route: "/api/tasks/:ref", method: "GET", commit: null })),
    at(6, line({ sqlstate: "23505", constraint: "messages_pkey" })),
  ];
  const window = { since: new Date("2026-12-12T00:00:00Z"), until: new Date("2026-12-12T08:00:00Z") };
  expect(uncovered(entries, window, 2)).toEqual([["2026-12-12T01:10:00.000Z", "2026-12-12T06:10:00.000Z"]]);
  const text = report(entries, window);
  expect(text).toContain("Failed: 4.");
  expect(text).toContain("| GET /api/tasks/:ref · HTTP 502 · - | 2 |");
  expect(text).toContain("| POST /api/conversations/:target/messages · INTERNAL · - | 1 |");
  expect(text).toContain("| POST /api/conversations/:target/messages · INTERNAL · 23505 (messages_pkey) | 1 |");
  expect(text).toContain("| commit | count |\n|---|---:|\n| 0123456789ab | 3 |\n| unknown | 1 |\n");
  expect(text).toContain("2026-12-12T01:10:00.000Z – 2026-12-12T06:10:00.000Z");
});

it("names every commit that had a failure, however many there were", () => {
  const commits = Array.from({ length: 21 }, (_, i) => `c${String(i).padStart(11, "0")}`);
  const text = report(commits.map((commit) => at(1, line({ commit }))), { since: new Date("2026-12-12T00:00:00Z"), until: new Date("2026-12-12T02:00:00Z") });
  expect(commits.filter((commit) => text.includes(`| ${commit} | 1 |`))).toEqual(commits);
});

it("keeps a Fly token's own scheme and adds one only to a bare token", () => {
  expect(flyAuthorization("FlyV1 fm2_abc,fm2_def")).toBe("FlyV1 fm2_abc,fm2_def");
  expect(flyAuthorization("fm2_abc\n")).toBe("FlyV1 fm2_abc");
  expect(flyAuthorization("oldPersonalToken")).toBe("Bearer oldPersonalToken");
});
