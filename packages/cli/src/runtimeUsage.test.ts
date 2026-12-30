import type { RunnerDto, RuntimeUsageResponse } from "@pier/shared/protocol";
import { describe, expect, it } from "vitest";

import { ApiError, UsageError, type Client } from "./api.ts";
import { runnersCommand } from "./manage.ts";
import { formatRunnersUsage, readRunnersUsage } from "./runtimeUsage.ts";

const NOW = new Date("2026-12-12T14:40:00.000Z");
const fail = (): never => {
  throw new Error("not used");
};

const machine = (id: string, name: string, runtimes: RunnerDto["runtimes"]): RunnerDto =>
  ({
    id,
    name,
    online: true,
    connected_at: null,
    created_at: "2026-12-09T00:00:00.000Z",
    agents: ["scout"],
    runtimes,
    version: null,
    build_sha: null,
    speaks: null,
    pause: null,
    accepts_work: true,
    task_slots: 2,
  }) as unknown as RunnerDto;

const MINI = machine("id-mini", "studio-mini", {
  claude: { status: "ok", models: [] },
  codex: { status: "ok", models: [] },
  antigravity: { status: "unavailable", reason: "not installed" },
} as RunnerDto["runtimes"]);
const ATTIC = machine("id-attic", "attic", null);

const CLAUDE: RuntimeUsageResponse = {
  runner_id: "id-mini",
  runtime: "claude",
  usage: {
    status: "available",
    plan: "Max",
    rate_limited: false,
    windows: [
      { label: "Current session", used_ratio: 0.42, resets_at: "2026-12-12T19:00:00.000Z" },
      { label: "Current week", used_ratio: 0.996, resets_at: "2026-12-13T07:59:00.000Z" },
      { label: "Opus week", used_ratio: 0.1, resets_at: "1970-01-01T00:00:00.000Z" },
    ],
  },
  read_at: "2026-12-12T14:28:00.000Z",
  can_redeem: false,
  redeem_note: "Claude's limit resets are spent in Claude Code itself, with its /limit-reset command, on this computer.",
};
const CODEX: RuntimeUsageResponse = {
  runner_id: "id-mini",
  runtime: "codex",
  usage: {
    status: "available",
    plan: "pro",
    account: "someone@example.com",
    rate_limited: true,
    windows: [{ label: "Codex · 1 week", used_ratio: 1, resets_at: "2026-12-14T08:00:00.000Z" }],
    credits: { available: true, balance: "1234.5678" },
    limit_resets: { available: 1 },
  },
  read_at: "2026-12-12T12:30:00.000Z",
  refresh_failed: { status: "unavailable", reason: "Codex did not answer in time.", at: "2026-12-12T14:37:00.000Z" },
  limit: {
    runner_id: "id-mini",
    runner_name: "studio-mini",
    runtime: "codex",
    failure: "quota",
    limit_type: "weekly",
    reason: "You've hit your usage limit.",
    reset_reported: true,
    until: "2026-12-14T08:00:00.000Z",
    since: "2026-12-12T13:00:00.000Z",
  },
  can_redeem: false,
};

/** A server with the two machines; `usage` answers each runtime's read, or throws for it. */
function server(usage: (runtime: string) => RuntimeUsageResponse | Error, mini = MINI) {
  const asked: string[] = [];
  const shown: string[] = [];
  const client: Client = {
    get: <T>(path: string): Promise<T> => {
      asked.push(path);
      if (path === "/api/runners") return Promise.resolve({ runners: [mini, ATTIC] } as T);
      const runtime = /runtime-usage\/([^?]+)/.exec(path)?.[1] ?? "";
      const answer = usage(runtime);
      return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer as T);
    },
    post: fail,
    put: fail,
    delete: fail,
    upload: fail,
    download: fail,
    patch: fail,
  };
  const show = <T>(response: T, asText: (response: T) => string): void => {
    shown.push(asText(response));
  };
  return { asked, shown, client, context: { client, show } };
}

describe("pier runners --usage (T-407)", () => {
  it("marks a disabled runtime and skips it even on a forced refresh", async () => {
    const { context, asked, shown } = server(() => CODEX, { ...MINI, disabled_runtimes: ["claude"] });
    await runnersCommand(context, ["--usage", "--refresh"]);
    expect(asked).toEqual(["/api/runners", "/api/runners/id-mini/runtime-usage/codex?refresh=true"]);
    expect(shown[0]).toContain("claude (off)");
  });

  it("reads each other Claude account of a computer that is signed in there too, by its name (T-2321)", async () => {
    const accounts = [{ name: "computer" }, { name: "team" }, { name: "spare", problem: "signed_out" as const }];
    const mini = { ...MINI, claude_accounts: { supported: true, default_account: { name: "team" }, accounts } };
    const { context, asked, shown } = server((runtime) => (runtime === "claude" ? CLAUDE : CODEX), mini);
    await runnersCommand(context, ["--usage", "--refresh"]);
    const url = "/api/runners/id-mini/runtime-usage";
    expect(asked).toEqual(["/api/runners", `${url}/claude?refresh=true`, `${url}/codex?refresh=true`, `${url}/claude?refresh=true&account=team`]);
    expect(shown[0]).toContain('claude, account "team"');

    const off = server(() => CODEX, { ...mini, disabled_runtimes: ["claude"] });
    await runnersCommand(off.context, ["--usage"]);
    expect(off.asked).toEqual(["/api/runners", `${url}/codex`]);
  });

  it("reads the runtimes the Computers page shows a card for, and asks for a fresh read only with --refresh", async () => {
    const plain = server((runtime) => (runtime === "claude" ? CLAUDE : CODEX));
    await runnersCommand(plain.context, ["--usage"]);
    expect(plain.asked).toEqual(["/api/runners", "/api/runners/id-mini/runtime-usage/claude", "/api/runners/id-mini/runtime-usage/codex"]);

    const fresh = server((runtime) => (runtime === "claude" ? CLAUDE : CODEX));
    await runnersCommand(fresh.context, ["--usage", "--refresh"]);
    expect(fresh.asked.slice(1)).toEqual(["/api/runners/id-mini/runtime-usage/claude?refresh=true", "/api/runners/id-mini/runtime-usage/codex?refresh=true"]);

    const list = server(() => CLAUDE);
    await runnersCommand(list.context, []);
    expect(list.asked).toEqual(["/api/runners"]);
    await expect(runnersCommand(list.context, ["--refresh"])).rejects.toThrow(UsageError);
    await expect(runnersCommand(list.context, ["--usge"])).rejects.toThrow();
  });

  it("says each window's use and reset as the page does, when it was read, and why a refresh kept an older read", async () => {
    const { client } = server((runtime) => (runtime === "claude" ? CLAUDE : CODEX));
    const read = await readRunnersUsage(client, { runners: [MINI, ATTIC] }, false);
    expect(formatRunnersUsage(read, (runner) => `${runner.name}  online`, NOW)).toBe(
      [
        "studio-mini  online",
        "  claude: plan Max, read 12 min ago (2026-12-12 14:28 UTC)",
        "    Current session: 42% used; resets in 4 h 20 min, 2026-12-12 19:00 UTC",
        "    Current week: >99% used; resets in 17 h 19 min, 2026-12-13 07:59 UTC",
        "    Opus week: 10% used",
        "    Claude's limit resets are spent in Claude Code itself, with its /limit-reset command, on this computer.",
        "  codex: plan pro, someone@example.com, rate limited now, read 2 h 10 min ago (2026-12-12 12:30 UTC)",
        "    Codex · 1 week: 100% used; resets in 1 d 17 h, 2026-12-14 08:00 UTC",
        "    credits: 1,234.57",
        "    holds 1 limit reset; only an owner spends one, on the Computers page",
        "    the last refresh, 3 min ago, read nothing new: Codex did not answer in time.",
        "    Pier's agents wait: the account reached a usage limit (weekly); it resets at 2026-12-14 08:00 UTC",
        "attic  online",
        "  No enabled runtime on this machine has reported being installed and signed in.",
      ].join("\n"),
    );
  });

  it("says why one runtime could not be read and shows the others, but stops at a refusal of the caller", async () => {
    const offline = new ApiError(503, { error: { code: "RUNNER_UNAVAILABLE", message: "studio-mini is not connected, so its usage cannot be read now." } });
    const { shown, context } = server((runtime) => (runtime === "claude" ? offline : { ...CODEX, usage: { status: "reauth_required", reason: "Log in again." } }));
    await runnersCommand(context, ["--usage"]);
    expect(shown[0]).toContain("  claude: not read: studio-mini is not connected, so its usage cannot be read now.");
    expect(shown[0]).toMatch(/ {2}codex: must be logged in again, read .* ago \(2026-12-12 12:30 UTC\): Log in again\./);

    const refused = new ApiError(403, { error: { code: "FORBIDDEN", message: "Only an owner, or an agent an owner made an admin, can read a computer's runtime usage." } });
    const member = server(() => refused);
    await expect(runnersCommand(member.context, ["--usage"])).rejects.toBe(refused);
    expect(member.shown).toEqual([]);
  });
});
