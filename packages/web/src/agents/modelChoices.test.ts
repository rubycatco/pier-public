import { describe, expect, it } from "vitest";

import type { RunnerDto } from "@pier/shared/protocol";

import { effortAfterModelChange, effortChoices, modelChoices } from "./modelChoices.ts";

const runner = (runtimes: RunnerDto["runtimes"]): RunnerDto => ({
  id: "r1",
  name: "air",
  online: true,
  connected_at: null,
  created_at: "2026-12-06T00:00:00.000Z",
  agents: [],
  runtimes,
  version: null,
  build_sha: null,
  speaks: null,
  pause: null,
  accepts_work: true,
  task_slots: 4,
  machine: { memory: null, disk: null },
});

const air = runner({
  codex: {
    status: "ok",
    models: [
      { id: "gpt-6.2-sol", display_name: "GPT-6.2 Sol", effort_levels: ["low", "medium", "high"], default_effort: "medium", default: true },
      { id: "gpt-6.2-astra", effort_levels: ["high", "xhigh"] },
      { id: "plain" },
    ],
  },
  claude: { status: "unavailable", reason: "It is not logged in on this machine." },
});

const values = (choices: { options: readonly { value: string | null }[] }) => choices.options.map((option) => option.value);

describe("an agent's model and effort", () => {
  it("are chosen from what the runtime on its computer offers, after the runtime's default, which is named when known", () => {
    const models = modelChoices(air, "codex", null);
    expect(values(models)).toEqual([null, "gpt-6.2-sol", "gpt-6.2-astra", "plain"]);
    expect(models.options[0]?.label).toBe("Default (GPT-6.2 Sol)");

    // With no model chosen, the efforts are those of the model the runtime would use.
    expect(values(effortChoices(air, "codex", null, null))).toEqual([null, "low", "medium", "high"]);
    expect(effortChoices(air, "codex", null, null).options[0]?.label).toBe("Default (medium)");
    expect(values(effortChoices(air, "codex", "gpt-6.2-astra", null))).toEqual([null, "high", "xhigh"]);
    expect(effortChoices(air, "codex", "plain", null).note).toBe("The runtime lists no efforts for this model.");
  });

  it("keep a value that is no longer offered, so that opening the form changes nothing", () => {
    expect(modelChoices(air, "codex", "gpt-5.5").options.at(-1)).toEqual({ value: "gpt-5.5", label: "gpt-5.5 (not offered)" });
    expect(values(effortChoices(air, "codex", "gpt-6.2-astra", "medium"))).toEqual([null, "high", "xhigh", "medium"]);
  });

  it("drop an effort the newly chosen model does not take, and keep one it does", () => {
    expect(effortAfterModelChange(air, "codex", "gpt-6.2-astra", "medium")).toBeNull();
    expect(effortAfterModelChange(air, "codex", "gpt-6.2-astra", "high")).toBe("high");
    expect(effortAfterModelChange(air, "codex", null, "high")).toBe("high");
  });

  it("say why there is only the default to choose", () => {
    expect(modelChoices(air, "claude", null)).toEqual({ options: [{ value: null, label: "Default" }], note: "It is not logged in on this machine." });
    expect(modelChoices(runner(null), "codex", null).note).toBe("Its models are listed once the daemon on air connects.");
    expect(modelChoices(air, "antigravity", null).note).toBe("air did not say.");
    expect(modelChoices(undefined, "codex", null).note).toBe("Pick a computer to see its models.");
  });
});
