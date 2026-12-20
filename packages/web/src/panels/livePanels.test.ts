import { describe, expect, it } from "vitest";

import type { LivePanelRunDto } from "@pier/shared/protocol";

import {
  byPanel,
  discussingSentence,
  discussionsBySeq,
  discussStartedNote,
  discussTarget,
  joinNames,
  livePanelRunsIn,
  panelRuntimeName,
  stopNote,
} from "./livePanels.ts";

function live(id: string, runtime: string, target: string, overrides: Partial<LivePanelRunDto> = {}): LivePanelRunDto {
  return {
    id,
    panel_id: "panel-1",
    kind: "discuss",
    trigger: "manual",
    runtime,
    model: `${runtime}-model`,
    runner_id: "runner-1",
    runner_name: "mini",
    conversation: { id: `conv ${target}`, kind: target.startsWith("T-") ? "task" : "thread", name: null, target },
    task_ref: null,
    started_at: "2026-12-19T10:00:00.000Z",
    ...overrides,
  };
}

describe("panelRuntimeName", () => {
  it("names the two panel families and capitalizes any other runtime", () => {
    expect(panelRuntimeName("claude")).toBe("Claude");
    expect(panelRuntimeName("codex")).toBe("Codex");
    expect(panelRuntimeName("pi")).toBe("Pi");
  });
});

describe("joinNames", () => {
  it("joins one, two and three names as a sentence does", () => {
    expect(joinNames([])).toBe("");
    expect(joinNames(["Claude"])).toBe("Claude");
    expect(joinNames(["Claude", "Codex"])).toBe("Claude and Codex");
    expect(joinNames(["Claude", "Codex", "Pi"])).toBe("Claude, Codex and Pi");
  });
});

describe("discussTarget", () => {
  it("is the message under a channel for a chat message", () => {
    expect(discussTarget("#general", { kind: "chat", conv_seq: 12 })).toBe("#general:12");
  });

  it("offers nothing for events, threads, direct conversations or an unknown channel", () => {
    expect(discussTarget("#general", { kind: "event", conv_seq: 12 })).toBeUndefined();
    expect(discussTarget("#general:12", { kind: "chat", conv_seq: 3 })).toBeUndefined();
    expect(discussTarget("@ada", { kind: "chat", conv_seq: 3 })).toBeUndefined();
    expect(discussTarget(undefined, { kind: "chat", conv_seq: 3 })).toBeUndefined();
  });
});

describe("livePanelRunsIn", () => {
  it("keeps the runs of one conversation and kind, oldest first", () => {
    const runs = [
      live("b", "codex", "#general:12", { started_at: "2026-12-19T10:00:02.000Z" }),
      live("a", "claude", "#general:12", { started_at: "2026-12-19T10:00:01.000Z" }),
      live("c", "codex", "#general:13"),
      live("d", "codex", "T-4", { kind: "review" }),
    ];
    expect(livePanelRunsIn(runs, "conv #general:12", "discuss").map((run) => run.id)).toEqual(["a", "b"]);
    expect(livePanelRunsIn(runs, "conv T-4", "discuss")).toEqual([]);
    expect(livePanelRunsIn(runs, "conv T-4").map((run) => run.id)).toEqual(["d"]);
    expect(livePanelRunsIn(undefined, "conv T-4")).toEqual([]);
  });
});

describe("byPanel", () => {
  it("keeps a panel's models together, oldest panel first", () => {
    const runs = [
      live("claude-a", "claude", "#general:12", { panel_id: "a", started_at: "2026-12-19T10:00:01.000Z" }),
      live("codex-b", "codex", "T-4", { panel_id: "b", started_at: "2026-12-19T10:00:02.000Z" }),
      live("codex-a", "codex", "#general:12", { panel_id: "a", started_at: "2026-12-19T10:00:03.000Z" }),
    ];
    expect(byPanel(runs).map((run) => run.id)).toEqual(["claude-a", "codex-a", "codex-b"]);
  });
});

describe("stopNote", () => {
  it("says the review or discussion ends when no other model of it is at work", () => {
    const review = live("codex-r", "codex", "T-4", { panel_id: "r", kind: "review" });
    const other = live("claude-d", "claude", "#general:12", { panel_id: "d" });
    expect(stopNote(review, [review, other])).toBe("This ends the review at once: no other model is at work on it, and its card says Codex was stopped.");
    expect(stopNote(other, [review, other])).toBe("This ends the discussion at once: no other model is at work on it, and its card says Claude was stopped.");
  });

  it("says who goes on in the same discussion", () => {
    const claude = live("claude-d", "claude", "#general:12", { panel_id: "d" });
    const codex = live("codex-d", "codex", "#general:12", { panel_id: "d" });
    expect(stopNote(claude, [claude, codex])).toBe("This stops Claude at once and its card says so; Codex goes on with the discussion.");
  });
});

describe("discussingSentence", () => {
  it("names who is still discussing", () => {
    expect(discussingSentence([{ runtime: "claude" }, { runtime: "codex" }])).toBe("Claude and Codex are discussing this message.");
    expect(discussingSentence([{ runtime: "codex" }])).toBe("Codex is discussing this message.");
    expect(discussingSentence([])).toBe("The models are discussing this message.");
  });
});

describe("discussionsBySeq", () => {
  it("says a discussion on the row of the message it is under, in that channel only", () => {
    const shown = discussionsBySeq("#general", [
      live("a", "claude", "#general:12"),
      live("b", "codex", "#general:12"),
      live("c", "codex", "#design:12"),
      live("d", "codex", "T-4", { kind: "review" }),
    ]);
    expect([...shown.keys()]).toEqual([12]);
    expect(shown.get(12)).toMatchObject({
      seq: 12,
      target: "#general:12",
      handles: [],
      inlineText: "Claude, Codex discussing",
      label: "Claude and Codex are discussing #general:12",
    });
    expect(shown.get(12)?.runIds.size).toBe(0);
  });

  it("is empty outside a channel", () => {
    expect(discussionsBySeq(undefined, [live("a", "claude", "#general:12")]).size).toBe(0);
    expect(discussionsBySeq("@ada", [live("a", "claude", "@ada:12")]).size).toBe(0);
  });
});

describe("discussStartedNote", () => {
  it("says both models answer blind", () => {
    expect(
      discussStartedNote([
        { runtime: "claude", status: "running" },
        { runtime: "codex", status: "running" },
      ]),
    ).toBe("Claude and Codex answer without seeing each other; one card with their answers lands in the thread.");
  });

  it("says which model cannot answer and why", () => {
    expect(
      discussStartedNote([
        { runtime: "claude", status: "running" },
        { runtime: "codex", status: "unavailable", reason: "Codex is at its usage limit until 14:00." },
      ]),
    ).toBe("Claude answers alone; its card lands in the thread. Codex is unavailable: Codex is at its usage limit until 14:00.");
  });
});
