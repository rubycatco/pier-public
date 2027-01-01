import { describe, expect, it } from "vitest";

import type { RuntimeCatalogDto, RuntimeModelDto } from "@pier/shared/protocol";

import { namedModels } from "./names.ts";

const catalog = (...models: Partial<RuntimeModelDto>[]): RuntimeCatalogDto => ({ status: "ok", models: models.map((model) => ({ id: "m", default: false, ...model })), exec: {} });
const names = (runtime: string, ...models: Partial<RuntimeModelDto>[]): string[] => [...namedModels(runtime, catalog(...models)).keys()];

describe("the names models are called by", () => {
  it("are the runtime, the model as the page shows it, and the effort, one name for each", () => {
    expect(names("codex", { id: "gpt-6.3-astra", display_name: "GPT-6.3 Astra", effort_levels: ["high", "xhigh"] })).toEqual(["codex-gpt-6.3-astra-high", "codex-gpt-6.3-astra-xhigh"]);
    expect(names("claude", { id: "opus[1m]", display_name: "Opus 5.6 (1M context)", effort_levels: ["max"] })).toEqual(["claude-opus-5.6-1m-context-max"]);
    expect(namedModels("claude", catalog({ id: "opus", display_name: "Opus 5.6", effort_levels: ["max"] })).get("claude-opus-5.6-max")).toEqual({ name: "claude-opus-5.6-max", runtime: "claude", model: "opus", effort: "max", shown: "Opus 5.6" });
  });

  it("say the runtime once, and end without an effort where there is none to choose", () => {
    expect(names("grok", { id: "grok-4.7", display_name: "Grok 4.7" })).toEqual(["grok-4.7"]);
    expect(names("claude", { id: "claude-haiku-5-5" })).toEqual(["claude-haiku-5-5"]);
    expect(names("grok", { id: "x1", display_name: "模型" })).toEqual(["grok-x1"]);
  });

  it("are there only for a computer that can run the runtime so, and the first of two alike counts", () => {
    expect(namedModels("claude", { status: "ok", models: [{ id: "a", default: true }] }).size).toBe(0);
    expect(namedModels("claude", undefined).size).toBe(0);
    expect(namedModels("claude", { status: "unavailable", reason: "Not installed." }).size).toBe(0);
    expect(namedModels("claude", catalog({ id: "a", display_name: "Same" }, { id: "b", display_name: "same" })).get("claude-same")?.model).toBe("a");
  });
});
