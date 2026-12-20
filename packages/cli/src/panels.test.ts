import { describe, expect, it } from "vitest";

import type { PanelDto, PanelResponse, RunsResponse, TaskDto } from "@pier/shared/protocol";

import { UsageError, type Client } from "./api.ts";
import { formatRuns, formatTask } from "./format.ts";
import { discussCommand, formatPanelResponse, taskReviewCommand } from "./panels.ts";

const sampleDiscussPanel = (status: PanelDto["status"] = "running"): PanelDto => ({
  id: "11111111-2222-4333-8444-555555555555",
  kind: "discuss",
  trigger: "manual",
  status,
  conversation: {
    id: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
    kind: "thread",
    name: null,
    target: "#general:12",
  },
  task_ref: null,
  requested_by: "alice",
  subject: {
    kind: "message",
    source_target: "#general:12",
    source_seq: 12,
    unfetched_urls: ["https://github.com/makecindy/cindy"],
  },
  models: [
    {
      id: "22222222-2222-4333-8444-555555555555",
      runtime: "claude",
      model: "claude-opus-5-5",
      runner_name: "mac",
      status: status === "running" ? "running" : "completed",
      ...(status === "running"
        ? {}
        : {
            position: "Split review out of Actor identity",
            flip_condition: "If interactive multi-turn chat is needed",
            body: "Eliminates hop exhaustion.",
          }),
      started_at: "2026-12-19T07:00:00.000Z",
      ended_at: status === "running" ? null : "2026-12-19T07:00:10.000Z",
    },
  ],
  message_seq: status === "running" ? null : 1,
  created_at: "2026-12-19T07:00:00.000Z",
  deadline_at: "2026-12-19T07:05:00.000Z",
  settled_at: status === "running" ? null : "2026-12-19T07:00:10.000Z",
});

function stubClient(handlers: {
  post?: (path: string, body: unknown) => Promise<unknown>;
  get?: (path: string) => Promise<unknown>;
}): Client {
  return {
    get: async <T>(path: string) => (await handlers.get!(path)) as T,
    post: async <T>(path: string, body: unknown) => (await handlers.post!(path, body)) as T,
    patch: async () => {
      throw new Error("unexpected patch");
    },
    put: async () => {
      throw new Error("unexpected put");
    },
    delete: async () => {
      throw new Error("unexpected delete");
    },
    upload: async () => {
      throw new Error("unexpected upload");
    },
    download: async () => {
      throw new Error("unexpected download");
    },
  };
}

const noopShow = () => {};

describe("CLI pier discuss and pier task review", () => {
  it("validates targets and option combinations before calling the server", async () => {
    const noopClient = stubClient({});

    await expect(discussCommand({ client: noopClient, show: noopShow }, ["#general"])).rejects.toThrow(UsageError);
    await expect(discussCommand({ client: noopClient, show: noopShow }, ["@alice:3"])).rejects.toThrow(UsageError);
    await expect(discussCommand({ client: noopClient, show: noopShow }, ["T-12:3"])).rejects.toThrow(UsageError);

    await expect(
      taskReviewCommand({ client: noopClient, show: noopShow }, ["T-42", "--plan", "D-12", "--repo", "pier"]),
    ).rejects.toThrow(UsageError);
    await expect(
      taskReviewCommand({ client: noopClient, show: noopShow }, ["T-42", "--commit", "abc1234", "--pr", "10"]),
    ).rejects.toThrow(UsageError);
  });

  it("dispatches pier discuss with an idempotency key and long-polls when --wait is given", async () => {
    const calls: string[] = [];
    let postedBody: Record<string, unknown> | undefined;
    const client = stubClient({
      post: async (path, body) => {
        calls.push(`POST ${path}`);
        postedBody = body as Record<string, unknown>;
        return { panel: sampleDiscussPanel("running") } satisfies PanelResponse;
      },
      get: async (path) => {
        calls.push(`GET ${path}`);
        return { panel: sampleDiscussPanel("completed") } satisfies PanelResponse;
      },
    });

    let rendered = "";
    const code = await discussCommand(
      {
        client,
        show: (response, asText) => {
          rendered = asText(response);
        },
      },
      ["general:12", "--wait"],
    );

    expect(code).toBe(0);
    expect(typeof postedBody?.idempotency_key).toBe("string");
    expect(calls).toEqual([
      "POST /api/conversations/%23general%3A12/discuss",
      "GET /api/panels/11111111-2222-4333-8444-555555555555?wait=25",
    ]);
    expect(rendered).toContain("completed");
    expect(rendered).toContain("Split review out of Actor identity");
    expect(rendered).toContain("#general:12:1");
  });

  it("formats live headless panels in pier runs and active_panel in pier task show", () => {
    const runsOutput = formatRuns(
      {
        runs: [],
        limits: [],
        queued: [],
        panels: [
          {
            id: "33333333-2222-4333-8444-555555555555",
            panel_id: "11111111-2222-4333-8444-555555555555",
            kind: "review",
            trigger: "pr",
            runtime: "codex",
            model: "gpt-6.2-astra",
            runner_id: "44444444-2222-4333-8444-555555555555",
            runner_name: "mac",
            conversation: {
              id: "55555555-2222-4333-8444-555555555555",
              kind: "task",
              name: null,
              target: "T-42",
            },
            task_ref: "T-42",
            started_at: "2026-12-19T07:00:00.000Z",
            activity: "Thinking",
            last_activity_at: "2026-12-19T07:00:05.000Z",
          },
        ],
      } satisfies RunsResponse,
      new Date("2026-12-19T07:00:15.000Z"),
    );
    expect(runsOutput).toContain("Headless panels:");
    expect(runsOutput).toContain("panel:codex");
    expect(runsOutput).toContain("in T-42");
    expect(runsOutput).toContain("Thinking (10 s ago)");

    const taskOutput = formatTask({
      id: "66666666-2222-4333-8444-555555555555",
      ref: "T-42",
      title: "Review isolation",
      status: "in_progress",
      waiting_on: null,
      waiting_note: null,
      waiting_for: null,
      waiting_for_kind: null,
      waiting_event_id: null,
      waiting_since: null,
      decisions: [],
      assignee: "max",
      created_by: "alice",
      home: { id: "77777777-2222-4333-8444-555555555555", kind: "channel", name: "dev", target: "#dev" },
      workroom_conversation_id: "55555555-2222-4333-8444-555555555555",
      origin_message_id: null,
      labels: { review: "pr" },
      result: null,
      depends_on: [],
      blocked: false,
      workspaces: [],
      active_run: null,
      active_panel: {
        id: "11111111-2222-4333-8444-555555555555",
        trigger: "pr",
        runtime: "codex",
        started_at: "2026-12-19T07:00:00.000Z",
      },
      created_at: "2026-12-19T06:55:00.000Z",
      updated_at: "2026-12-19T07:00:00.000Z",
    } satisfies TaskDto);
    expect(taskOutput).toContain("headless codex review running");
    expect(taskOutput).toContain("(auto review=pr)");
    expect(formatPanelResponse({ panel: sampleDiscussPanel("running") })).toContain("Discussion panel");
  });
});
