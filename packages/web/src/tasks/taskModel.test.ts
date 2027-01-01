import { describe, expect, it } from "vitest";

import { groupOf, modelGroups, modelInHeader, pickIn } from "./taskModel.ts";

const offer = (runtime: string, model: string, ...efforts: (string | null)[]) =>
  efforts.map((effort) => ({ name: `${runtime}-${model}${effort === null ? "" : `-${effort}`}`, runtime, effort, model: model.toUpperCase() }));

describe("the models a Task may be written with", () => {
  const groups = modelGroups([
    ...offer("claude", "haiku-4.5", null),
    ...offer("claude", "opus-5.10", "high"),
    ...offer("claude", "opus-5.6", "high", "low", "max", "medium", "xhigh"),
    ...offer("codex", "gpt-6-sol", "low", "ultra", "weird", "xhigh"),
  ]);

  it("are listed once each, the newest of a family first, with their efforts from low to high", () => {
    expect(groups.map(({ runtime, label, choices }) => [runtime, label, choices.map(({ effort }) => effort)])).toEqual([
      ["claude", "opus-5.10", ["high"]],
      ["claude", "opus-5.6", ["low", "medium", "high", "xhigh", "max"]],
      ["claude", "haiku-4.5", [null]],
      ["codex", "gpt-6-sol", ["low", "xhigh", "ultra", "weird"]],
    ]);
    expect(groupOf(groups, "codex-gpt-6-sol-ultra")?.label).toBe("gpt-6-sol");
    expect(groupOf(groups, "codex-gpt-6-sol-max")).toBeUndefined();
  });

  it("keep the effort from one to the next where it is offered, and else take high or the lowest", () => {
    const [, opus, haiku, sol] = groups;
    expect(pickIn(opus!, "xhigh").name).toBe("claude-opus-5.6-xhigh");
    expect(pickIn(opus!, "ultra").name).toBe("claude-opus-5.6-high");
    expect(pickIn(sol!, "medium").name).toBe("codex-gpt-6-sol-low");
    expect(pickIn(haiku!, "high").name).toBe("claude-haiku-4.5");
  });
});

describe("the model in a Task's header", () => {
  const model = { name: "codex-gpt-6-sol-low", runtime: "codex", effort: "low" };
  const owner = { mayChange: true, agent: true };

  it("can be changed on an open Task that an agent has, or whose model was chosen", () => {
    expect(modelInHeader({ status: "in_progress", assignee: "keel", model: null }, owner)).toBe("change");
    expect(modelInHeader({ status: "backlog", assignee: null, model }, { ...owner, agent: false })).toBe("change");
    expect(modelInHeader({ status: "todo", assignee: null, model: null }, { ...owner, agent: false })).toBe("none");
  });

  it("is only read on a closed Task, and by whoever may not change it", () => {
    expect(modelInHeader({ status: "done", assignee: "keel", model }, owner)).toBe("read");
    expect(modelInHeader({ status: "done", assignee: "keel", model: null }, owner)).toBe("none");
    expect(modelInHeader({ status: "in_progress", assignee: "keel", model }, { ...owner, mayChange: false })).toBe("read");
  });

  it("is not there from a server that does not tell", () => {
    expect(modelInHeader({ status: "in_progress", assignee: "keel" }, owner)).toBe("none");
  });
});
