import { describe, expect, it } from "vitest";

import { modelText, modelWords } from "./modelWords.ts";

const model = (name: string, runtime: string, effort: string | null) => ({ name, runtime, effort });

describe("a model in words", () => {
  it("leaves out the runtime, which is the icon beside it, and sets the effort apart", () => {
    expect(modelWords(model("codex-gpt-6.3-astra-xhigh", "codex", "xhigh"))).toEqual({ model: "gpt-6.3-astra", effort: "xhigh" });
    expect(modelText(model("claude-opus-5.6-high", "claude", "high"))).toBe("opus-5.6 high");
    expect(modelText(model("claude-haiku-4.5", "claude", null))).toBe("haiku-4.5");
  });

  it("keeps the name of a model that is named like its runtime, and one it cannot take apart", () => {
    expect(modelText(model("grok-4.7", "grok", null))).toBe("grok-4.7");
    expect(modelWords(model("something-else", "codex", "high"))).toEqual({ model: "something-else", effort: "high" });
  });
});
