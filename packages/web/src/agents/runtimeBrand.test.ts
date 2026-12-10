import { AGENT_RUNTIMES } from "@pier/shared/protocol";
import { describe, expect, it } from "vitest";

import { runtimeBrandIcons } from "./runtimeBrand.ts";

describe("runtimeBrandIcons", () => {
  it("provides standalone SVG data URLs for every supported runtime", () => {
    for (const runtime of AGENT_RUNTIMES) {
      const icons = runtimeBrandIcons(runtime);
      expect(icons, `missing brand icon for ${runtime}`).not.toBeNull();
      expect(icons?.light.startsWith("data:image/svg+xml,")).toBe(true);
      expect(icons?.dark.startsWith("data:image/svg+xml,")).toBe(true);
    }
  });

  it("uses distinct light and dark standalone variants for Codex and single color assets for Claude Code and Antigravity", () => {
    const claude = runtimeBrandIcons("claude");
    const codex = runtimeBrandIcons("codex");
    const antigravity = runtimeBrandIcons("antigravity");

    expect(claude).not.toBeNull();
    expect(claude?.light).toBe(claude?.dark);
    expect(decodeURIComponent(claude!.light)).toContain("#D97757");

    expect(codex).not.toBeNull();
    expect(codex?.light).not.toBe(codex?.dark);
    expect(decodeURIComponent(codex!.light)).toContain('fill="#000"');
    expect(decodeURIComponent(codex!.dark)).toContain('fill="#fff"');

    expect(antigravity).not.toBeNull();
    expect(antigravity?.light).toBe(antigravity?.dark);
    expect(decodeURIComponent(antigravity!.light)).toContain("<title>Antigravity</title>");
  });

  it("returns null for unknown runtimes and Object.prototype keys", () => {
    expect(runtimeBrandIcons("scripted")).toBeNull();
    expect(runtimeBrandIcons("")).toBeNull();
    expect(runtimeBrandIcons("CLAUDE")).toBeNull();
    expect(runtimeBrandIcons("toString")).toBeNull();
    expect(runtimeBrandIcons("constructor")).toBeNull();
  });
});
