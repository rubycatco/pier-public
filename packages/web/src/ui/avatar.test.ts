import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import {
  AVATAR_PALETTES,
  HUMAN_AVATAR_PALETTES,
  MAX_AVATAR_SEED_LENGTH,
  generateHumanPixelAvatar,
  generatePixelAvatar,
} from "@pier/shared/protocol";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { AVATAR_PICKER_OPTION_COUNT, generateRandomAvatarSeeds, validateAvatarSeedInput } from "./AvatarPicker.tsx";
import { Avatar, ChannelIcon, channelSigil } from "./bits.tsx";

describe("Avatar rendering", () => {
  it("renders circular crisp-edge H-1a pixel portraits for humans at 36px (3x)", () => {
    const expected = generateHumanPixelAvatar("marlow");
    const html = renderToStaticMarkup(createElement(Avatar, { handle: "marlow", agent: false }));
    expect(html).toContain("rounded-full");
    expect(html).toContain(`data-human-avatar-palette="${expected.palette}"`);
    expect(html).toContain(`data-human-avatar-hair="${expected.hair}"`);
    expect(html).toContain(`data-human-avatar-outfit="${expected.outfit}"`);
    expect(html).toContain('viewBox="0 0 12 12"');
    expect(html).toContain('shape-rendering="crispEdges"');
    expect(html).toContain('class="size-9"');
    const rects = html.match(/<rect\b/g) ?? [];
    expect(rects).toHaveLength(expected.rects.length);
  });

  it("uses viewBox=\"-1 -1 14 14\" (2x) with bottom bleed rects for small 28px human avatars", () => {
    const expected = generateHumanPixelAvatar("marlow");
    const html = renderToStaticMarkup(createElement(Avatar, { handle: "marlow", agent: false, size: "small" }));
    expect(html).toContain("rounded-full");
    expect(html).toContain("size-7");
    expect(html).toContain('viewBox="-1 -1 14 14"');
    const rects = html.match(/<rect\b/g) ?? [];
    expect(rects).toHaveLength(expected.rects.length + expected.bottomBleedRects.length);
  });

  it("uses strict integer scaling for medium (48px / 4x) and large (72px / 6x) human avatars", () => {
    const medium = renderToStaticMarkup(createElement(Avatar, { handle: "marlow", agent: false, size: "medium" }));
    expect(medium).toContain('viewBox="0 0 12 12"');
    expect(medium).toContain('class="size-12"');

    const large = renderToStaticMarkup(createElement(Avatar, { handle: "marlow", agent: false, size: "large" }));
    expect(large).toContain('viewBox="0 0 12 12"');
    expect(large).toContain('class="size-18"');
  });

  it("uses custom seed for humans and falls back to handle when seed is null or blank", () => {
    const custom = generateHumanPixelAvatar("cove-7a3f");
    const withCustom = renderToStaticMarkup(
      createElement(Avatar, { handle: "marlow", agent: false, seed: "cove-7a3f" }),
    );
    expect(withCustom).toContain(`data-human-avatar-palette="${custom.palette}"`);
    expect(withCustom).toContain(`data-human-avatar-hair="${custom.hair}"`);

    const fallback = generateHumanPixelAvatar("marlow");
    for (const emptySeed of [null, undefined, "   "]) {
      const html = renderToStaticMarkup(createElement(Avatar, { handle: "marlow", agent: false, seed: emptySeed }));
      expect(html).toContain(`data-human-avatar-palette="${fallback.palette}"`);
      expect(html).toContain(`data-human-avatar-hair="${fallback.hair}"`);
    }
  });

  it("renders square crisp-edge inline SVG pixel avatars for agents at 36px (3x)", () => {
    const expected = generatePixelAvatar("qi");
    const html = renderToStaticMarkup(createElement(Avatar, { handle: "qi", agent: true }));
    expect(html).toContain("rounded-lg");
    expect(html).toContain(`data-avatar-palette="${expected.palette}"`);
    expect(html).toContain(`data-avatar-species="${expected.species}"`);
    expect(html).toContain('viewBox="0 0 12 12"');
    expect(html).toContain('shape-rendering="crispEdges"');
    expect(html).toContain('class="size-9"');
    const rects = html.match(/<rect\b/g) ?? [];
    expect(rects).toHaveLength(expected.rects.length);
  });

  it("uses 2px inset padding and a 24px (2x) inner SVG for small 28px agent avatars", () => {
    const html = renderToStaticMarkup(createElement(Avatar, { handle: "scout", agent: true, size: "small" }));
    expect(html).toContain("size-7 p-0.5");
    expect(html).toContain('class="size-6"');
  });

  it("supports an explicit seed override without changing the handle prop", () => {
    const fromSeed = generatePixelAvatar("alt-seed-99");
    const html = renderToStaticMarkup(createElement(Avatar, { handle: "qi", agent: true, seed: "alt-seed-99" }));
    expect(html).toContain(`data-avatar-palette="${fromSeed.palette}"`);
    expect(html).toContain(`data-avatar-species="${fromSeed.species}"`);
  });

  it("renders tiny 24px (2x) avatars on the full 12x12 grid, round for humans and square for agents", () => {
    const human = renderToStaticMarkup(createElement(Avatar, { handle: "marlow", agent: false, size: "tiny", seed: "harbour-1" }));
    expect(human).toContain("rounded-full");
    expect(human).toContain("size-6");
    expect(human).toContain('viewBox="0 0 12 12"');

    const agent = renderToStaticMarkup(createElement(Avatar, { handle: "max", agent: true, size: "tiny" }));
    expect(agent).toContain("rounded-md");
    expect(agent).toContain("size-6");
    expect(agent).toContain('viewBox="0 0 12 12"');
  });

  it("renders icon (16px) and icon-sm (14px) avatars matching sidebar ChannelIcon dimensions", () => {
    const desktopHuman = renderToStaticMarkup(createElement(Avatar, { handle: "marlow", agent: false, size: "icon" }));
    expect(desktopHuman).toContain("rounded-full");
    expect(desktopHuman).toContain("size-4");
    expect(desktopHuman).toContain('viewBox="0 0 12 12"');

    const desktopAgent = renderToStaticMarkup(createElement(Avatar, { handle: "pick", agent: true, size: "icon" }));
    expect(desktopAgent).toContain("rounded-sm");
    expect(desktopAgent).toContain("size-4");
    expect(desktopAgent).toContain('viewBox="0 0 12 12"');

    const mobileHuman = renderToStaticMarkup(createElement(Avatar, { handle: "marlow", agent: false, size: "icon-sm" }));
    expect(mobileHuman).toContain("rounded-full");
    expect(mobileHuman).toContain("size-3.5");
    expect(mobileHuman).toContain('viewBox="0 0 12 12"');

    const mobileAgent = renderToStaticMarkup(createElement(Avatar, { handle: "tibo", agent: true, size: "icon-sm" }));
    expect(mobileAgent).toContain("rounded-sm");
    expect(mobileAgent).toContain("size-3.5");
    expect(mobileAgent).toContain('viewBox="0 0 12 12"');
  });
});

describe("ChannelIcon rendering", () => {
  it("renders distinct hash and padlock icons for public and private channels", () => {
    expect(channelSigil("channel")).toBe("hash");
    expect(channelSigil("private")).toBe("lock");

    const pub = renderToStaticMarkup(createElement(ChannelIcon, { kind: "channel" }));
    const priv = renderToStaticMarkup(createElement(ChannelIcon, { kind: "private" }));
    expect(pub).toContain('aria-hidden="true"');
    expect(priv).toContain('aria-hidden="true"');
    expect(pub).not.toEqual(priv);
    expect(pub).toContain("M5 9h14");
    expect(priv).toContain("M8 11V7a4 4 0 0 1 8 0v4");
  });
});

function kebabToCamel(name: string): string {
  return name.replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());
}

function parseCustomProps(block: string, prefix: string): Record<string, string> {
  const vars: Record<string, string> = {};
  const pattern = new RegExp(`--${prefix}-([a-z-]+):\\s*([^;]+);`, "gi");
  for (const match of block.matchAll(pattern)) {
    const key = match[1];
    const value = match[2]?.trim();
    if (key !== undefined && value !== undefined) {
      vars[kebabToCamel(key)] = value.startsWith("#") ? value.toLowerCase() : value;
    }
  }
  return vars;
}

function extractRuleVars(section: string, selector: string, prefix: string): Record<string, string> {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = section.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`));
  return match?.[1] === undefined ? {} : parseCustomProps(match[1], prefix);
}

describe("avatar palette CSS tokens", () => {
  const cssPath = fileURLToPath(new URL("../index.css", import.meta.url));
  const css = readFileSync(cssPath, "utf8");
  const darkMarker = "@media (prefers-color-scheme: dark)";
  const markerIndex = css.lastIndexOf(darkMarker);
  const lightSection = css.slice(0, markerIndex);
  const darkSection = css.slice(markerIndex);

  it("stays in lockstep with AVATAR_PALETTES for both light and dark modes", () => {
    expect(markerIndex).toBeGreaterThan(0);

    const sharedLight = extractRuleVars(lightSection, "[data-avatar-palette]", "avatar");
    const sharedDark = { ...sharedLight, ...extractRuleVars(darkSection, "[data-avatar-palette]", "avatar") };

    for (const palette of AVATAR_PALETTES) {
      const selector = `[data-avatar-palette="${palette.name}"]`;
      const lightVars = { ...sharedLight, ...extractRuleVars(lightSection, selector, "avatar") };
      const darkVars = { ...lightVars, ...sharedDark, ...extractRuleVars(darkSection, selector, "avatar") };

      expect(lightVars).toEqual(palette.light);
      expect(darkVars).toEqual(palette.dark);
    }
  });

  it("stays in lockstep with HUMAN_AVATAR_PALETTES for both light and dark modes", () => {
    expect(markerIndex).toBeGreaterThan(0);

    const sharedLight = extractRuleVars(lightSection, "[data-human-avatar-palette]", "human-avatar");
    const sharedDark = { ...sharedLight, ...extractRuleVars(darkSection, "[data-human-avatar-palette]", "human-avatar") };

    for (const palette of HUMAN_AVATAR_PALETTES) {
      const selector = `[data-human-avatar-palette="${palette.name}"]`;
      const lightVars = { ...sharedLight, ...extractRuleVars(lightSection, selector, "human-avatar") };
      const darkVars = { ...lightVars, ...sharedDark, ...extractRuleVars(darkSection, selector, "human-avatar") };

      expect(lightVars).toEqual(palette.light);
      expect(darkVars).toEqual(palette.dark);
    }
  });
});

describe("AvatarPicker helpers", () => {
  it("generates diverse valid random seeds while avoiding excluded seeds", () => {
    let state = 12345;
    const seededRandom = () => {
      state = (state * 1664525 + 1013904223) >>> 0;
      return state / 0x1_0000_0000;
    };

    const avoid = new Set(["marlow", "anchor-0000"]);
    const seeds = generateRandomAvatarSeeds(AVATAR_PICKER_OPTION_COUNT, avoid, seededRandom);

    expect(seeds).toHaveLength(AVATAR_PICKER_OPTION_COUNT);
    expect(new Set(seeds).size).toBe(AVATAR_PICKER_OPTION_COUNT);
    for (const seed of seeds) {
      expect(avoid.has(seed)).toBe(false);
      expect(validateAvatarSeedInput(seed)).toEqual({ ok: true, value: seed });
    }

    const palettes = new Set(seeds.map((s) => generateHumanPixelAvatar(s).palette));
    const hairs = new Set(seeds.map((s) => generateHumanPixelAvatar(s).hair));
    expect(palettes.size).toBeGreaterThanOrEqual(6);
    expect(hairs.size).toBeGreaterThanOrEqual(6);
  });

  it("validates custom seed input and maps blank input to null (handle default)", () => {
    expect(validateAvatarSeedInput("")).toEqual({ ok: true, value: null });
    expect(validateAvatarSeedInput("   ")).toEqual({ ok: true, value: null });
    expect(validateAvatarSeedInput("  harbour-42  ")).toEqual({ ok: true, value: "harbour-42" });
    expect(validateAvatarSeedInput("a".repeat(MAX_AVATAR_SEED_LENGTH))).toEqual({
      ok: true,
      value: "a".repeat(MAX_AVATAR_SEED_LENGTH),
    });

    expect(validateAvatarSeedInput("a".repeat(MAX_AVATAR_SEED_LENGTH + 1)).ok).toBe(false);
    expect(validateAvatarSeedInput("bad\nseed").ok).toBe(false);
    expect(validateAvatarSeedInput("bad\tseed").ok).toBe(false);
  });
});
