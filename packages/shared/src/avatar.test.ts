// Beside `protocol/`, not in it: what is in there imports nothing from outside it, a test runner included.
import { describe, expect, it } from "vitest";

import {
  AVATAR_EXPRESSIONS,
  AVATAR_GRID_SIZE,
  AVATAR_HEADGEAR,
  AVATAR_PALETTE_NAMES,
  AVATAR_PALETTES,
  AVATAR_SLOTS,
  AVATAR_SPECIES,
  HUMAN_AVATAR_EXPRESSIONS,
  HUMAN_AVATAR_HAIR_STYLES,
  HUMAN_AVATAR_OUTFITS,
  HUMAN_AVATAR_PALETTES,
  HUMAN_AVATAR_SLOTS,
  MAX_AVATAR_SEED_LENGTH,
  type AvatarSlot,
  type HumanAvatarSlot,
  avatarColorIndex,
  compressAvatarGrid,
  effectiveAvatarSeed,
  generateHumanPixelAvatar,
  generatePixelAvatar,
  isValidAvatarSeed,
} from "./protocol/avatar.ts";

function legacyAvatarColorIndex(handle: string): number {
  let hash = 0;
  for (const character of handle) hash = (hash * 31 + (character.codePointAt(0) ?? 0)) % 1_000_003;
  return hash % 8;
}

describe("avatarColorIndex", () => {
  it.each([
    "",
    "a",
    "qi",
    "marlow",
    "max",
    "pick",
    "sam",
    "scout",
    "tibo",
    "v50",
    "keel",
    "spar",
    "sextant",
    "agent_01-beta",
    "码头小伙计",
  ])("matches the legacy avatarColor hash for %j", (handle) => {
    const index = avatarColorIndex(handle);
    expect(index).toBe(legacyAvatarColorIndex(handle));
    expect(index).toBeGreaterThanOrEqual(0);
    expect(index).toBeLessThan(AVATAR_PALETTES.length);
  });
});

describe("generatePixelAvatar", () => {
  const validSlots = new Set<string>(AVATAR_SLOTS);
  const sampleSeeds = [
    "",
    "qi",
    "max",
    "pick",
    "sam",
    "scout",
    "tibo",
    "v50",
    ...Array.from({ length: 500 }, (_, index) => `agent-${index}`),
  ];

  it("is deterministic for any seed", () => {
    for (const seed of ["qi", "max", "pick", "sam", "scout", "tibo", "v50", "harbour-bot-42"]) {
      expect(generatePixelAvatar(seed)).toEqual(generatePixelAvatar(seed));
    }
  });

  it("produces valid 12x12 grids and equivalent RLE rects for every seed", () => {
    for (const seed of sampleSeeds) {
      const avatar = generatePixelAvatar(seed);
      expect(avatar.seed).toBe(seed);
      expect(avatar.size).toBe(AVATAR_GRID_SIZE);
      expect(avatar.paletteIndex).toBe(avatarColorIndex(seed));
      expect(avatar.palette).toBe(AVATAR_PALETTE_NAMES[avatar.paletteIndex]);
      expect(avatar.grid).toHaveLength(AVATAR_GRID_SIZE);

      let filledPixels = 0;
      for (const row of avatar.grid) {
        expect(row).toHaveLength(AVATAR_GRID_SIZE);
        for (const cell of row) {
          if (cell !== null) {
            expect(validSlots.has(cell)).toBe(true);
            filledPixels += 1;
          }
        }
      }

      // Every critter has a distinct silhouette that leaves breathing room around the edges.
      expect(filledPixels).toBeGreaterThanOrEqual(30);
      expect(filledPixels).toBeLessThan(AVATAR_GRID_SIZE * AVATAR_GRID_SIZE);

      // Reconstruct the grid from RLE rects and verify exact pixel-for-pixel equivalence.
      const reconstructed: (AvatarSlot | null)[][] = Array.from({ length: AVATAR_GRID_SIZE }, () =>
        Array.from({ length: AVATAR_GRID_SIZE }, () => null),
      );
      for (const rect of avatar.rects) {
        expect(rect.x).toBeGreaterThanOrEqual(0);
        expect(rect.y).toBeGreaterThanOrEqual(0);
        expect(rect.y).toBeLessThan(AVATAR_GRID_SIZE);
        expect(rect.width).toBeGreaterThanOrEqual(1);
        expect(rect.x + rect.width).toBeLessThanOrEqual(AVATAR_GRID_SIZE);
        expect(validSlots.has(rect.slot)).toBe(true);

        for (let dx = 0; dx < rect.width; dx += 1) {
          const row = reconstructed[rect.y];
          expect(row?.[rect.x + dx]).toBeNull();
          if (row !== undefined) row[rect.x + dx] = rect.slot;
        }
      }
      expect(reconstructed).toEqual(avatar.grid);
      expect(avatar.rects.length).toBeLessThan(filledPixels);
    }
  });

  it("enforces per-species accessory and expression conflict rules", () => {
    const noHeadSpecies = new Set(["cat", "buoy", "angler", "whale"]);
    const noScarfSpecies = new Set(["crab", "buoy", "angler", "whale"]);
    const noBlushSpecies = new Set(["buoy", "angler"]);

    for (const seed of sampleSeeds) {
      const avatar = generatePixelAvatar(seed);
      if (noHeadSpecies.has(avatar.species)) {
        expect(avatar.headgear).toBe("none");
      }
      if (avatar.species === "crab") {
        expect(avatar.headgear).not.toBe("beret");
        expect(avatar.headgear).not.toBe("bucket");
      }
      if (avatar.species === "otter") {
        expect(avatar.headgear).not.toBe("bucket");
      }
      if (noScarfSpecies.has(avatar.species)) {
        expect(avatar.scarf).toBe(false);
      }
      if (noBlushSpecies.has(avatar.species)) {
        expect(avatar.blush).toBe(false);
      }
      if (avatar.species === "puffin") {
        expect(avatar.expression).toBe("normal");
      }
    }
  });

  it("covers all palettes, species, orientations, accessories and expressions independently", () => {
    const palettes = new Set<string>();
    const species = new Set<string>();
    const headgear = new Set<string>();
    const expressions = new Set<string>();
    const paletteSpeciesPairs = new Set<string>();
    let flippedCount = 0;
    let plainCount = 0;
    let scarfCount = 0;
    let blushCount = 0;

    for (const seed of sampleSeeds) {
      const avatar = generatePixelAvatar(seed);
      palettes.add(avatar.palette);
      species.add(avatar.species);
      headgear.add(avatar.headgear);
      expressions.add(avatar.expression);
      paletteSpeciesPairs.add(`${avatar.palette}:${avatar.species}`);
      if (avatar.flipped) flippedCount += 1;
      if (avatar.headgear === "none" && !avatar.scarf) plainCount += 1;
      if (avatar.scarf) scarfCount += 1;
      if (avatar.blush) blushCount += 1;
    }

    expect(palettes.size).toBe(AVATAR_PALETTE_NAMES.length);
    expect(species.size).toBe(AVATAR_SPECIES.length);
    expect(headgear.size).toBe(AVATAR_HEADGEAR.length);
    expect(expressions.size).toBe(AVATAR_EXPRESSIONS.length);
    // Palette and species vary independently (72 combinations possible; well over 40 should appear in 500+ seeds).
    expect(paletteSpeciesPairs.size).toBeGreaterThan(50);

    const flipRatio = flippedCount / sampleSeeds.length;
    expect(flipRatio).toBeGreaterThan(0.35);
    expect(flipRatio).toBeLessThan(0.65);

    // At least 35% stay unadorned (plain roll plus species without headgear/scarf).
    expect(plainCount / sampleSeeds.length).toBeGreaterThan(0.35);
    expect(scarfCount).toBeGreaterThan(0);
    expect(blushCount).toBeGreaterThan(0);
  });
});

describe("compressAvatarGrid", () => {
  it("merges adjacent horizontal cells of the same slot and splits different slots", () => {
    const rects = compressAvatarGrid([
      [null, "primary", "primary", "primary", "shade", "shade", null, "accent"],
      ["ink", null, "ink"],
    ]);
    expect(rects).toEqual([
      { x: 1, y: 0, width: 3, slot: "primary" },
      { x: 4, y: 0, width: 2, slot: "shade" },
      { x: 7, y: 0, width: 1, slot: "accent" },
      { x: 0, y: 1, width: 1, slot: "ink" },
      { x: 2, y: 1, width: 1, slot: "ink" },
    ]);
  });
});

describe("generateHumanPixelAvatar", () => {
  const validSlots = new Set<string>(HUMAN_AVATAR_SLOTS);
  const sampleSeeds = [
    "",
    "marlow",
    "alice",
    "bob",
    "chris",
    "dana",
    "ellen",
    "frank",
    "grace",
    "henry",
    ...Array.from({ length: 500 }, (_, index) => `human-${index}`),
  ];

  it("is deterministic and preserves color memory via avatarColorIndex", () => {
    for (const seed of ["marlow", "alice", "bob", "berth-42", "码头船长"]) {
      const first = generateHumanPixelAvatar(seed);
      const second = generateHumanPixelAvatar(seed);
      expect(first).toEqual(second);
      expect(first.paletteIndex).toBe(avatarColorIndex(seed));
      expect(first.palette).toBe(AVATAR_PALETTE_NAMES[first.paletteIndex]);
    }
    // marlow keeps stone color memory.
    expect(generateHumanPixelAvatar("marlow").palette).toBe("stone");
  });

  it("produces valid 12x12 grids, equivalent RLE rects, and bottom bleed rects at y=12", () => {
    for (const seed of sampleSeeds) {
      const avatar = generateHumanPixelAvatar(seed);
      expect(avatar.seed).toBe(seed);
      expect(avatar.size).toBe(AVATAR_GRID_SIZE);
      expect(avatar.grid).toHaveLength(AVATAR_GRID_SIZE);

      let filledPixels = 0;
      for (const row of avatar.grid) {
        expect(row).toHaveLength(AVATAR_GRID_SIZE);
        for (const cell of row) {
          if (cell !== null) {
            expect(validSlots.has(cell)).toBe(true);
            filledPixels += 1;
          }
        }
      }
      expect(filledPixels).toBeGreaterThanOrEqual(45);
      expect(filledPixels).toBeLessThan(AVATAR_GRID_SIZE * AVATAR_GRID_SIZE);

      const reconstructed: (HumanAvatarSlot | null)[][] = Array.from({ length: AVATAR_GRID_SIZE }, () =>
        Array.from({ length: AVATAR_GRID_SIZE }, () => null),
      );
      for (const rect of avatar.rects) {
        expect(rect.x).toBeGreaterThanOrEqual(0);
        expect(rect.y).toBeGreaterThanOrEqual(0);
        expect(rect.y).toBeLessThan(AVATAR_GRID_SIZE);
        expect(rect.width).toBeGreaterThanOrEqual(1);
        expect(rect.x + rect.width).toBeLessThanOrEqual(AVATAR_GRID_SIZE);
        expect(validSlots.has(rect.slot)).toBe(true);
        for (let dx = 0; dx < rect.width; dx += 1) {
          const row = reconstructed[rect.y];
          expect(row?.[rect.x + dx]).toBeNull();
          if (row !== undefined) row[rect.x + dx] = rect.slot;
        }
      }
      expect(reconstructed).toEqual(avatar.grid);

      // Bottom bleed repeats row 11 at y=12 for crisp 28px circular edge anchoring.
      expect(avatar.bottomBleedRects.length).toBeGreaterThan(0);
      const bleedRow: (HumanAvatarSlot | null)[] = Array.from({ length: AVATAR_GRID_SIZE }, () => null);
      for (const rect of avatar.bottomBleedRects) {
        expect(rect.y).toBe(AVATAR_GRID_SIZE);
        for (let dx = 0; dx < rect.width; dx += 1) {
          bleedRow[rect.x + dx] = rect.slot;
        }
      }
      expect(bleedRow).toEqual(avatar.grid[AVATAR_GRID_SIZE - 1]);
    }
  });

  it("never pairs scarf with bulky headwear or hood", () => {
    const bulky = new Set(["hood", "beanie", "beret", "bucket"]);
    for (const seed of sampleSeeds) {
      const avatar = generateHumanPixelAvatar(seed);
      if (bulky.has(avatar.hair)) {
        expect(avatar.outfit).not.toBe("scarf");
      }
    }
  });

  it("covers all 8 palettes, 9 hair/headwear styles, 4 outfits, 3 expressions, flips and blush independently", () => {
    const palettes = new Set<string>();
    const hairs = new Set<string>();
    const outfits = new Set<string>();
    const expressions = new Set<string>();
    const paletteHairPairs = new Set<string>();
    let flippedCount = 0;
    let blushCount = 0;

    for (const seed of sampleSeeds) {
      const avatar = generateHumanPixelAvatar(seed);
      palettes.add(avatar.palette);
      hairs.add(avatar.hair);
      outfits.add(avatar.outfit);
      expressions.add(avatar.expression);
      paletteHairPairs.add(`${avatar.palette}:${avatar.hair}`);
      if (avatar.flipped) flippedCount += 1;
      if (avatar.blush) blushCount += 1;
    }

    expect(HUMAN_AVATAR_PALETTES).toHaveLength(AVATAR_PALETTE_NAMES.length);
    expect(palettes.size).toBe(AVATAR_PALETTE_NAMES.length);
    expect(hairs.size).toBe(HUMAN_AVATAR_HAIR_STYLES.length);
    expect(outfits.size).toBe(HUMAN_AVATAR_OUTFITS.length);
    expect(expressions.size).toBe(HUMAN_AVATAR_EXPRESSIONS.length);
    expect(paletteHairPairs.size).toBeGreaterThan(50);

    const flipRatio = flippedCount / sampleSeeds.length;
    expect(flipRatio).toBeGreaterThan(0.35);
    expect(flipRatio).toBeLessThan(0.65);
    expect(blushCount).toBeGreaterThan(0);
  });
});

describe("avatar seed validation and fallback", () => {
  it("validates trimmed printable single-line seeds up to MAX_AVATAR_SEED_LENGTH", () => {
    expect(isValidAvatarSeed("berth-42")).toBe(true);
    expect(isValidAvatarSeed("码头船长")).toBe(true);
    expect(isValidAvatarSeed("a".repeat(MAX_AVATAR_SEED_LENGTH))).toBe(true);

    expect(isValidAvatarSeed("")).toBe(false);
    expect(isValidAvatarSeed(" leading")).toBe(false);
    expect(isValidAvatarSeed("trailing ")).toBe(false);
    expect(isValidAvatarSeed("a".repeat(MAX_AVATAR_SEED_LENGTH + 1))).toBe(false);
    expect(isValidAvatarSeed("line1\nline2")).toBe(false);
    expect(isValidAvatarSeed("tab\there")).toBe(false);
    expect(isValidAvatarSeed("del\x7fchar")).toBe(false);
    expect(isValidAvatarSeed("c1\u0085char")).toBe(false);
  });

  it("falls back to handle when custom avatarSeed is null, undefined, or blank", () => {
    expect(effectiveAvatarSeed("marlow")).toBe("marlow");
    expect(effectiveAvatarSeed("marlow", null)).toBe("marlow");
    expect(effectiveAvatarSeed("marlow", "   ")).toBe("marlow");
    expect(effectiveAvatarSeed("marlow", "  cove-7a3f  ")).toBe("cove-7a3f");
  });
});
