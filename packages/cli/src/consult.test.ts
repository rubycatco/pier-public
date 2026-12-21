import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, describe, expect, it, vi } from "vitest";

import type { PanelDto, PanelModelRunDto, PanelResponse } from "@pier/shared/protocol";

import { UsageError, type Client } from "./api.ts";
import { consultCommand, formatConsult } from "./consult.ts";

const scratch = mkdtempSync(join(tmpdir(), "consult-cli-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const PANEL_ID = "11111111-2222-4333-8444-555555555555";

const advisorRun = (overrides: Partial<PanelModelRunDto> = {}): PanelModelRunDto => ({
  id: "22222222-2222-4333-8444-555555555555",
  runtime: "codex",
  model: "gpt-6.2-astra",
  runner_name: "mini",
  status: "completed",
  body: "Yes.\n\nBut index the predicate.",
  started_at: "2026-12-20T10:00:00.000Z",
  ended_at: "2026-12-20T10:00:30.000Z",
  advisor: "astra",
  effort: "high",
  session: { turn: 2 },
  tokens: { input: 12_000, cache_read: 11_000, output: 800 },
  ...overrides,
});

const consultPanel = (status: PanelDto["status"], models: readonly PanelModelRunDto[]): PanelDto => ({
  id: PANEL_ID,
  kind: "consult",
  trigger: "manual",
  status,
  conversation: { id: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee", kind: "channel", name: "pier", target: "#pier" },
  task_ref: null,
  requested_by: "scout",
  subject: { kind: "question", channel: "#pier", question: "Partial index?", advisors: [] },
  models,
  message_seq: null,
  created_at: "2026-12-20T10:00:00.000Z",
  deadline_at: "2026-12-20T10:08:30.000Z",
  settled_at: null,
});

const unexpected = async () => {
  throw new Error("unexpected call");
};

function stubClient(handlers: { post?: (path: string, body: unknown) => Promise<unknown>; get?: (path: string) => Promise<unknown> }): Client {
  return {
    get: async <T>(path: string) => (await handlers.get!(path)) as T,
    post: async <T>(path: string, body: unknown) => (await handlers.post!(path, body)) as T,
    patch: unexpected,
    put: unexpected,
    delete: unexpected,
    upload: unexpected,
    download: unexpected,
  };
}

describe("pier consult", () => {
  it("refuses what it cannot ask before calling the server", async () => {
    const context = { client: stubClient({}), show: () => {} };
    await expect(consultCommand(context, [])).rejects.toThrow(UsageError);
    await expect(consultCommand(context, ["--all", "--advisor", "opus", "Why?"])).rejects.toThrow("--all asks every advisor");
    await expect(consultCommand(context, ["--panel", PANEL_ID, "Why?"])).rejects.toThrow("--panel waits for a consult already asked");
    await expect(consultCommand(context, ["--file", join(scratch, "missing.md"), "Why?"])).rejects.toThrow("Cannot read");
  });

  it("sends the question with its files, waits for the answers, and prints each advisor's line and answer", async () => {
    const plan = join(scratch, "plan.md");
    writeFileSync(plan, "Step 1: add the index.");
    const calls: string[] = [];
    let posted: Record<string, unknown> | undefined;
    const client = stubClient({
      post: async (path, body) => {
        calls.push(`POST ${path}`);
        posted = body as Record<string, unknown>;
        return { panel: consultPanel("running", [advisorRun({ status: "running", body: null, ended_at: null })]) } satisfies PanelResponse;
      },
      get: async (path) => {
        calls.push(`GET ${path}`);
        return { panel: consultPanel("completed", [advisorRun(), advisorRun({ advisor: "opus", runtime: "claude", model: null, effort: null, status: "timed_out", body: null, reason: "Out of time." })]) } satisfies PanelResponse;
      },
    });
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    let printed = "";
    try {
      const code = await consultCommand({ client, show: (response, asText) => (printed = asText(response)) }, [
        "--advisor",
        "astra",
        "--advisor",
        "opus",
        "--new",
        "--file",
        plan,
        "Partial",
        "index?",
      ]);
      expect(code).toBe(0);
      expect(stderr.mock.calls.join("")).toContain(`pier consult --panel ${PANEL_ID}`);
    } finally {
      stderr.mockRestore();
    }
    expect(calls).toEqual(["POST /api/consult", `GET /api/panels/${PANEL_ID}?wait=25`]);
    expect(posted).toMatchObject({
      question: "Partial index?",
      advisors: ["astra", "opus"],
      new: true,
      files: [{ name: "plan.md", text: "Step 1: add the index." }],
    });
    expect(typeof posted?.idempotency_key).toBe("string");
    expect(printed).toBe(
      [
        "astra (codex · gpt-6.2-astra · high), same session, answer 2: 12k in (11k from cache), 800 out, 30 s",
        "  │ Yes.\n  │ \n  │ But index the predicate.",
        "",
        "opus (claude · default model): timed out (Out of time.)",
      ].join("\n"),
    );
  });

  it("fails when no advisor answered, and waits for one already asked with --panel", async () => {
    const failed = { panel: consultPanel("failed", [advisorRun({ status: "failed", body: null, reason: "Broke." })]) } satisfies PanelResponse;
    const client = stubClient({ get: async () => failed });
    expect(await consultCommand({ client, show: () => {} }, ["--panel", PANEL_ID])).toBe(1);
    expect(formatConsult({ panel: consultPanel("running", []) })).toContain(`Wait for them: pier consult --panel ${PANEL_ID}`);
  });
});
