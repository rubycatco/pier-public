import { describe, expect, it } from "vitest";

import type { RuntimeCatalogDto } from "@pier/shared/protocol";

import { isolatedCatalogs, panelModelChoices } from "./isolatedModels.ts";

const usual = { value: null, label: "Computer default" };
const computer = (claude: RuntimeCatalogDto, accepts_work = true) => ({ accepts_work, runtimes: { claude } });
const models = (...ids: string[]) => computer({
  status: "ok",
  isolated_panel: true,
  models: ids.map((id, index) => ({ id, default: index === 0 })),
});

describe("choosing a model for isolated work", () => {
  it("lists a shared default by name, distinguishes identical labels and skips the literal default alias", () => {
    const a = computer({
      status: "ok",
      isolated_panel: true,
      models: [
        { id: "opus", default: true, display_name: "Opus" },
        { id: "sonnet", display_name: "Sonnet" },
        { id: "sonnet[1m]", display_name: "Sonnet" },
      ],
    });
    const b = models("opus", "sonnet", "default");
    expect(panelModelChoices(isolatedCatalogs([a, b], "claude"), "sonnet")).toEqual({
      options: [
        { value: null, label: "Computer default (Opus)" },
        { value: "opus", label: "Opus" },
        { value: "sonnet", label: "Sonnet (sonnet)" },
        { value: "sonnet[1m]", label: "Sonnet (sonnet[1m])" },
      ],
    });
    expect(panelModelChoices(isolatedCatalogs([models("default", "haiku")], "claude"), null).options).toEqual([usual, { value: "haiku", label: "haiku" }]);
  });

  it("uses only valid IDs offered for isolated work and leaves the default when none are known", () => {
    const computers = [
      { accepts_work: true, runtimes: null },
      computer({ status: "unavailable", reason: "Offline." }),
      computer({ status: "ok", models: [{ id: "old" }] }),
      computer({ status: "ok", isolated_panel: true, models: [{ id: "paused" }] }, false),
      { ...models("disabled"), disabled_runtimes: ["claude"] },
      models("-bad", "a b", "a".repeat(201), "provider/model:v1"),
    ];
    expect(panelModelChoices(isolatedCatalogs(computers, "claude"), null).options).toEqual([usual, { value: "provider/model:v1", label: "provider/model:v1" }]);
    expect(panelModelChoices(isolatedCatalogs(computers, "codex"), null).options).toEqual([usual]);
    expect(panelModelChoices(isolatedCatalogs([], "claude"), null).options).toEqual([usual]);
  });

  it("shows a choice that only some or no computers still list without promising a particular computer", () => {
    const a = models("opus", "sonnet");
    const b = models("haiku", "opus");
    const partial = panelModelChoices(isolatedCatalogs([a, b], "claude"), "sonnet");
    expect(partial.options.map(({ value }) => value)).toEqual([null, "opus", "sonnet", "haiku"]);
    expect(partial.options[0]).toEqual(usual);
    expect(partial.note).toContain("may not support");
    const stale = panelModelChoices(isolatedCatalogs([b], "claude"), "sonnet");
    expect(stale.options.at(-1)).toEqual({ value: "sonnet", label: "sonnet" });
    expect(stale.note).toContain("may not support");
  });
});
