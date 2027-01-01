import { describe, expect, it } from "vitest";

import type { LivePanelRunDto } from "@pier/shared/protocol";

import {
  byPanel,
  calledWords,
  joinNames,
  livePanelCount,
  livePanelHeading,
  livePanelRunsIn,
  nameOf,
  panelRunLabels,
  panelRunName,
  panelRuntimeName,
  stopNote,
} from "./livePanels.ts";

function live(id: string, runtime: string, target: string, overrides: Partial<LivePanelRunDto> = {}): LivePanelRunDto {
  return {
    id,
    panel_id: "panel-1",
    kind: "review",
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

/** One called with `pier exec` from T-4. */
function called(id: string, name: string, overrides: Partial<LivePanelRunDto> = {}): LivePanelRunDto {
  return live(id, name.split("-")[0]!, "T-4", { kind: "exec", name, ...overrides });
}

describe("nameOf", () => {
  it("gives the full name, and first the name the channel's guide has for it", () => {
    expect(nameOf(called("a", "codex-gpt-6.3-astra-xhigh"))).toBe("codex-gpt-6.3-astra-xhigh");
    expect(nameOf(called("a", "codex-gpt-6.3-astra-xhigh", { called_as: "reviewer" }))).toBe("reviewer (codex-gpt-6.3-astra-xhigh)");
  });
});

describe("livePanelRunsIn", () => {
  it("keeps the runs of one conversation and kind, oldest first", () => {
    const runs = [
      live("b", "codex", "#general:12", { started_at: "2026-12-19T10:00:02.000Z" }),
      live("a", "claude", "#general:12", { started_at: "2026-12-19T10:00:01.000Z" }),
      live("c", "codex", "#general:13"),
      live("d", "codex", "T-4"),
      called("e", "codex-gpt-6.3-astra-xhigh"),
    ];
    expect(livePanelRunsIn(runs, "conv #general:12", "review").map((run) => run.id)).toEqual(["a", "b"]);
    expect(livePanelRunsIn(runs, "conv #general:12", "exec")).toEqual([]);
    expect(livePanelRunsIn(runs, "conv T-4", "exec").map((run) => run.id)).toEqual(["e"]);
    expect(livePanelRunsIn(undefined, "conv T-4", "exec")).toEqual([]);
  });

  it("keeps models that started at once in the same order however they are read", () => {
    const later = called("z", "claude-opus-5.6-high", { panel_id: "later", started_at: "2026-12-19T10:05:00.000Z" });
    const [grok, codex, claude] = [called("1", "grok-4.7"), called("2", "codex-gpt-6.3-astra-xhigh"), called("3", "claude-opus-5.6-high")];
    for (const runs of [[later, grok, codex, claude], [claude, later, grok, codex]]) {
      expect(livePanelRunsIn(runs, "conv T-4", "exec").map((run) => run.id)).toEqual(["3", "2", "1", "z"]);
    }
  });
});

describe("calledWords", () => {
  it("says how many executors are at work, in one call or several", () => {
    expect(calledWords([{ panel_id: "a" }])).toEqual({ doing: "An executor is at work.", started: "Started", ends: "Its report lands here." });
    expect(calledWords([{ panel_id: "a" }, { panel_id: "a" }])).toEqual({ doing: "2 executors are at work.", started: "Started", ends: "Their reports land here." });
    expect(calledWords([{ panel_id: "a" }, { panel_id: "b" }]).started).toBe("The first started");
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

describe("livePanelCount", () => {
  it("counts the models in reviews and the executors apart", () => {
    const [review, exec] = [{ kind: "review" }, { kind: "exec" }] as const;
    expect([livePanelCount([review]), livePanelCount([exec]), livePanelCount([exec, review, exec])]).toEqual(["1 in reviews", "1 executor", "1 in reviews · 2 executors"]);
  });
});

describe("panelRunLabels", () => {
  it("says what a model is at work on, or that it is an executor", () => {
    expect(panelRunLabels({ kind: "review", trigger: "pr" }, "Codex")).toEqual({ atWork: "Codex is at work on a pull request review", stop: "Stop Codex in this pull request review" });
    expect(panelRunLabels({ kind: "exec", trigger: "manual" }, "Codex")).toEqual({ atWork: "Codex is at work as an executor", stop: "Stop Codex, an executor" });
  });
});

describe("stopNote", () => {
  it("says the review ends when no other model of it is at work, and otherwise who goes on", () => {
    const [codex, claude] = [live("codex-r", "codex", "T-4", { panel_id: "r" }), live("claude-r", "claude", "T-4", { panel_id: "r" })];
    const other = live("claude-s", "claude", "T-5", { panel_id: "s" });
    expect([panelRunName(codex), panelRunName({ ...codex, trigger: "pr" })]).toEqual(["Review", "Pull request review"]);
    expect(stopNote(codex, [codex, other])).toBe("This ends the review at once: no other model is at work on it, and its card says Codex was stopped.");
    expect(stopNote(claude, [claude, codex])).toBe("This stops Claude at once and its card says so; Codex goes on with the review.");
  });

  it("names executors in full, and says that a stopped one hands over what it wrote", () => {
    const [claude, codex] = [live("a", "claude", "T-4", { kind: "exec", name: "claude-opus-5.6-high" }), live("b", "codex", "T-4", { kind: "exec", name: "codex-gpt-6.3-astra-xhigh" })];
    expect(livePanelHeading([claude, { kind: "review" }])).toBe("Reviews and executors");
    expect(stopNote(claude, [claude, codex])).toBe("This stops claude-opus-5.6-high, which has a few seconds to hand over what it wrote. codex-gpt-6.3-astra-xhigh goes on.");
    expect(stopNote(claude, [claude])).toContain("No other executor is at work on this call.");
  });
});
