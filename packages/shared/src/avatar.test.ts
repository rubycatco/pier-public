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
  type HumanPixelAvatar,
  type PixelAvatar,
  avatarColorIndex,
  compressAvatarGrid,
  effectiveAvatarSeed,
  generateHumanPixelAvatar,
  generatePixelAvatar,
  isValidAvatarSeed,
} from "./protocol/avatar.ts";

// Compare facial features in a common orientation. The buoy lights up a dark screen.
function faceMarks(avatar: PixelAvatar | HumanPixelAvatar): string[] {
  const ink = "species" in avatar && avatar.species === "buoy" ? "cream" : "ink";
  return avatar.grid.slice(4, 9).map((row) => {
    const pixels = avatar.flipped ? row.toReversed() : row;
    return pixels.map((slot) => (slot === ink ? "#" : ".")).join("");
  });
}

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

  it("keeps established critters and accessories when their faces change", () => {
    expect(generatePixelAvatar("marlow")).toMatchObject({
      species: "squid", palette: "stone", flipped: true, headgear: "sailor", scarf: true, expression: "glasses",
    });
    expect(generatePixelAvatar("scout")).toMatchObject({
      species: "otter", palette: "stone", flipped: true, scarf: true, expression: "wink", blush: true,
    });
  });

  it("keeps hats, blush and scarves on the same pixels in Letterpress", () => {
    const beret = generatePixelAvatar("avatar-400").grid;
    expect(beret[0]?.[5]).toBe("accent");
    expect(beret[1]?.slice(4, 9)).toEqual(Array(5).fill("accent"));
    expect(beret[2]?.slice(4, 8)).toEqual(Array(4).fill("frame"));

    const otter = generatePixelAvatar("avatar-1000").grid;
    expect(otter[1]?.slice(4, 7)).toEqual(["leaf", null, "leaf"]);
    expect(otter[2]?.[5]).toBe("leaf");
    expect(otter[6]?.[2]).toBe("blush");
    expect(otter[6]?.[9]).toBe("blush");
    expect(otter[8]?.slice(3, 9)).toEqual(Array(6).fill("accent"));
    expect(otter[9]?.[7]).toBe("accent");

    // The scarf tail is on the other side when the otter faces left.
    expect(generatePixelAvatar("scout").grid[9]?.[4]).toBe("accent");
  });

  it("keeps each critter's expressions distinct under accessories, blush and mirroring", () => {
    const samples = sampleSeeds.map(generatePixelAvatar);
    for (const species of AVATAR_SPECIES) {
      const faces = new Map<string, string>();
      for (const avatar of samples) {
        if (avatar.species !== species) continue;
        const marks = faceMarks(avatar).join("\n");
        expect(marks).toContain("#");
        const previous = faces.get(avatar.expression);
        if (previous !== undefined) expect(marks).toBe(previous);
        faces.set(avatar.expression, marks);
      }
      expect(new Set(faces.values()).size).toBe(faces.size);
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

  it("preserves the hair, outfits, winks and glasses of selected seeds", () => {
    expect(generateHumanPixelAvatar("koala")).toMatchObject({
      palette: "sky", hair: "beanie", outfit: "collar", flipped: true, expression: "wink", blush: false,
    });
    expect(generateHumanPixelAvatar("cove-7a3f")).toMatchObject({
      palette: "teal", hair: "bucket", outfit: "collar", flipped: true, expression: "glasses", blush: false,
    });
  });

  it("gives every expression a visible mouth and distinct facial features across hairstyles", () => {
    const faces = new Map<string, string>();
    for (const seed of sampleSeeds) {
      const avatar = generateHumanPixelAvatar(seed);
      const rows = faceMarks(avatar);
      expect(rows.slice(2).some((row) => row.slice(4, 8).includes("#"))).toBe(true);
      const marks = rows.join("\n");
      const previous = faces.get(avatar.expression);
      if (previous !== undefined) expect(marks).toBe(previous);
      faces.set(avatar.expression, marks);
    }
    expect(new Set(faces.values()).size).toBe(HUMAN_AVATAR_EXPRESSIONS.length);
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

  it("covers all 8 palettes, 9 hair/headwear styles, 4 outfits, all expressions, flips and blush independently", () => {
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
