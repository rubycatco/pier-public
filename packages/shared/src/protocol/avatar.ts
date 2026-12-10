/**
 * Deterministic 12×12 "Harbour Critters" pixel avatars for Pier agents.
 *
 * Pure TypeScript with zero external dependencies so `@pier/shared/protocol`
 * remains fast for the CLI and directly portable to native clients (iOS).
 *
 * Color memory is preserved: `avatarColorIndex(seed)` uses the exact same
 * base-31 mod 1_000_003 hash as Pier's original `avatarColor(handle)`, mapping
 * each seed to one of eight sun-faded signal flag palettes. A separate FNV-1a
 * + Mulberry32 stream chooses species, facing, headgear, scarf, expression and
 * blush independently so color and silhouette never lock together.
 */

export const AVATAR_GRID_SIZE = 12;

/** Sun-faded signal flag palettes, in the order of the colors Pier gave handles before it drew avatars. */
export const AVATAR_PALETTE_NAMES = [
  "sky",
  "orange",
  "emerald",
  "amber",
  "rose",
  "teal",
  "lime",
  "stone",
] as const;
export type AvatarPaletteName = (typeof AVATAR_PALETTE_NAMES)[number];

/** Nine harbour critter silhouettes drawn on a 12×12 pixel grid. */
export const AVATAR_SPECIES = [
  "squid",
  "cat",
  "puffin",
  "crab",
  "buoy",
  "otter",
  "angler",
  "whale",
  "mist",
] as const;
export type AvatarSpecies = (typeof AVATAR_SPECIES)[number];

/** Semantic pixel slots mapped to light/dark colors by each palette. */
export const AVATAR_SLOTS = [
  "primary",
  "shade",
  "cream",
  "ink",
  "frame",
  "accent",
  "blush",
  "white",
  "leaf",
] as const;
export type AvatarSlot = (typeof AVATAR_SLOTS)[number];

export const AVATAR_HEADGEAR = [
  "none",
  "sailor",
  "beret",
  "bucket",
  "kelp",
  "beacon",
] as const;
export type AvatarHeadgear = (typeof AVATAR_HEADGEAR)[number];

export const AVATAR_EXPRESSIONS = [
  "normal",
  "sparkle",
  "wink",
  "glasses",
] as const;
export type AvatarExpression = (typeof AVATAR_EXPRESSIONS)[number];

export interface AvatarPaletteColors {
  readonly bg: string;
  readonly primary: string;
  readonly shade: string;
  readonly cream: string;
  readonly ink: string;
  readonly frame: string;
  readonly accent: string;
  readonly blush: string;
  readonly white: string;
  readonly leaf: string;
}

export interface AvatarPalette {
  readonly name: AvatarPaletteName;
  readonly light: AvatarPaletteColors;
  readonly dark: AvatarPaletteColors;
}

const SHARED_LIGHT = {
  ink: "#171c24",
  frame: "#1e242e",
  white: "#ffffff",
  leaf: "#458752",
} as const;

const SHARED_DARK = {
  ink: "#171c24",
  frame: "#1e242e",
  white: "#ffffff",
  leaf: "#5ca86b",
} as const;

/**
 * Light (warm paper stamp) and dark (harbour night) color tables for all eight
 * palettes. Shared by Web CSS and future native clients as the single source of truth.
 */
export const AVATAR_PALETTES: readonly AvatarPalette[] = [
  {
    name: "sky",
    light: {
      ...SHARED_LIGHT,
      bg: "#e5ecf0",
      primary: "#235d7e",
      shade: "#163f57",
      cream: "#f8f5ec",
      accent: "#e3622b",
      blush: "#d97a73",
    },
    dark: {
      ...SHARED_DARK,
      bg: "#1c2832",
      primary: "#4b8fb8",
      shade: "#2a5c7c",
      cream: "#f8f5ec",
      accent: "#e3622b",
      blush: "#e28a83",
    },
  },
  {
    name: "orange",
    light: {
      ...SHARED_LIGHT,
      bg: "#f3e8e2",
      primary: "#b8552a",
      shade: "#873b1a",
      cream: "#faf6ee",
      accent: "#297478",
      blush: "#e0897b",
    },
    dark: {
      ...SHARED_DARK,
      bg: "#2f221e",
      primary: "#dc7a4e",
      shade: "#9e4924",
      cream: "#faf6ee",
      accent: "#3b969b",
      blush: "#e8988b",
    },
  },
  {
    name: "emerald",
    light: {
      ...SHARED_LIGHT,
      bg: "#e5eee8",
      primary: "#277355",
      shade: "#194f3a",
      cream: "#f8f6ee",
      accent: "#d98a2b",
      blush: "#d9847c",
    },
    dark: {
      ...SHARED_DARK,
      bg: "#1b2b25",
      primary: "#4ca882",
      shade: "#276d51",
      cream: "#f8f6ee",
      accent: "#e69c3e",
      blush: "#e2918a",
    },
  },
  {
    name: "amber",
    light: {
      ...SHARED_LIGHT,
      bg: "#f3ede0",
      primary: "#b87822",
      shade: "#855413",
      cream: "#faf7f0",
      accent: "#235d7e",
      blush: "#d97c6c",
    },
    dark: {
      ...SHARED_DARK,
      bg: "#2e261c",
      primary: "#dca046",
      shade: "#9e671c",
      cream: "#faf7f0",
      accent: "#4b8fb8",
      blush: "#e48c7d",
    },
  },
  {
    name: "rose",
    light: {
      ...SHARED_LIGHT,
      bg: "#f2e6e8",
      primary: "#a33e52",
      shade: "#732838",
      cream: "#faf5f0",
      accent: "#d9952b",
      blush: "#e88e97",
    },
    dark: {
      ...SHARED_DARK,
      bg: "#2e2024",
      primary: "#d4697e",
      shade: "#913548",
      cream: "#faf5f0",
      accent: "#e3a33c",
      blush: "#f09ea6",
    },
  },
  {
    name: "teal",
    light: {
      ...SHARED_LIGHT,
      bg: "#e3efef",
      primary: "#247a80",
      shade: "#165357",
      cream: "#f7f6ee",
      accent: "#e3622b",
      blush: "#d97e75",
    },
    dark: {
      ...SHARED_DARK,
      bg: "#1a2b2d",
      primary: "#4ba8ae",
      shade: "#246f75",
      cream: "#f7f6ee",
      accent: "#e3622b",
      blush: "#e48d84",
    },
  },
  {
    name: "lime",
    light: {
      ...SHARED_LIGHT,
      bg: "#eceee3",
      primary: "#5e7d32",
      shade: "#415920",
      cream: "#f8f6ee",
      accent: "#d6613a",
      blush: "#d98278",
    },
    dark: {
      ...SHARED_DARK,
      bg: "#242a1e",
      primary: "#8bb056",
      shade: "#56732d",
      cream: "#f8f6ee",
      accent: "#e3724b",
      blush: "#e49087",
    },
  },
  {
    name: "stone",
    light: {
      ...SHARED_LIGHT,
      bg: "#eae9e4",
      primary: "#535c6b",
      shade: "#383f4a",
      cream: "#f8f6f0",
      accent: "#e3622b",
      blush: "#d8827c",
    },
    dark: {
      ...SHARED_DARK,
      bg: "#23272f",
      primary: "#8893a6",
      shade: "#535c6b",
      cream: "#f8f6f0",
      accent: "#e3622b",
      blush: "#e2908a",
    },
  },
] as const;

export interface AvatarRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly slot: AvatarSlot;
}

export interface PixelAvatar {
  readonly seed: string;
  readonly size: typeof AVATAR_GRID_SIZE;
  readonly paletteIndex: number;
  readonly palette: AvatarPaletteName;
  readonly species: AvatarSpecies;
  readonly flipped: boolean;
  readonly headgear: AvatarHeadgear;
  readonly scarf: boolean;
  readonly expression: AvatarExpression;
  readonly blush: boolean;
  /** Row-major 12×12 matrix (`grid[y][x]`), `null` for transparent background. */
  readonly grid: readonly (readonly (AvatarSlot | null)[])[];
  /** Horizontal run-length encoded rectangles covering every non-null pixel in `grid`. */
  readonly rects: readonly AvatarRect[];
}

type Cell = AvatarSlot | null;
type MutableGrid = Cell[][];

interface Point {
  readonly x: number;
  readonly y: number;
}

interface HorizontalSpan {
  readonly y: number;
  readonly xStart: number;
  readonly xEnd: number;
}

interface SpeciesSpec {
  readonly name: AvatarSpecies;
  readonly rows: readonly string[];
  /** Row directly above the top of the head, used to anchor headgear cleanly. */
  readonly headY?: number;
  readonly allowedHead: readonly Exclude<AvatarHeadgear, "none">[];
  readonly allowedExpressions: readonly Exclude<AvatarExpression, "normal">[];
  readonly sparklePoints?: readonly Point[];
  readonly winkPixels?: readonly { readonly x: number; readonly y: number; readonly slot: AvatarSlot }[];
  readonly glassesPixels?: readonly { readonly x: number; readonly y: number; readonly slot: AvatarSlot }[];
  readonly blushPoints?: readonly Point[];
  readonly scarf?: readonly HorizontalSpan[];
}

const CHAR_TO_SLOT: Readonly<Record<string, Cell>> = {
  ".": null,
  p: "primary",
  s: "shade",
  c: "cream",
  k: "ink",
  f: "frame",
  a: "accent",
  b: "blush",
  w: "white",
  l: "leaf",
};

const DEFAULT_SPECIES: SpeciesSpec = {
  name: "squid",
  rows: [
    "............",
    "............",
    "....pppp....",
    "...ppppcp...",
    "..pppppppp..",
    ".sppkppkpps.",
    "..pppppppp..",
    "..pppppppp..",
    "...pppppp...",
    "..s.p..p.s..",
    ".s.p...p..s.",
    "............",
  ],
  headY: 1,
  allowedHead: ["sailor", "beret", "bucket", "kelp", "beacon"],
  allowedExpressions: ["sparkle", "wink", "glasses"],
  sparklePoints: [
    { x: 4, y: 4 },
    { x: 7, y: 4 },
  ],
  winkPixels: [{ x: 7, y: 5, slot: "shade" }],
  glassesPixels: [
    { x: 3, y: 5, slot: "frame" },
    { x: 5, y: 5, slot: "frame" },
    { x: 6, y: 5, slot: "frame" },
    { x: 8, y: 5, slot: "frame" },
  ],
  blushPoints: [
    { x: 3, y: 6 },
    { x: 8, y: 6 },
  ],
  scarf: [
    { y: 8, xStart: 3, xEnd: 8 },
    { y: 9, xStart: 4, xEnd: 4 },
  ],
};

const SPECIES_SPECS: readonly SpeciesSpec[] = [
  DEFAULT_SPECIES,
  {
    name: "cat",
    rows: [
      "............",
      "............",
      "....p....p..",
      "....pp..pp..",
      "....pkppkp..",
      "...ppkppkpp.",
      ".s.ppccccpp.",
      ".s..pppppp..",
      ".ss.ppccpp..",
      "..sspssssp..",
      "....s....s..",
      "............",
    ],
    allowedHead: [],
    allowedExpressions: ["sparkle", "wink"],
    sparklePoints: [
      { x: 5, y: 4 },
      { x: 8, y: 4 },
    ],
    winkPixels: [
      { x: 8, y: 4, slot: "primary" },
      { x: 8, y: 5, slot: "shade" },
    ],
    blushPoints: [
      { x: 4, y: 6 },
      { x: 9, y: 6 },
    ],
    scarf: [
      { y: 7, xStart: 4, xEnd: 9 },
      { y: 8, xStart: 8, xEnd: 8 },
    ],
  },
  {
    name: "puffin",
    rows: [
      "............",
      "............",
      "....pppp....",
      "...pppppp...",
      "...pccccp...",
      "...pcckcpaa.",
      "...pccccpa..",
      "..sppccpps..",
      "..sppccpps..",
      "...sppppss..",
      "....a..a....",
      "............",
    ],
    headY: 1,
    allowedHead: ["sailor", "beret", "bucket", "beacon"],
    allowedExpressions: [],
    blushPoints: [{ x: 5, y: 6 }],
    scarf: [
      { y: 7, xStart: 3, xEnd: 8 },
      { y: 8, xStart: 4, xEnd: 4 },
    ],
  },
  {
    name: "crab",
    rows: [
      "............",
      "..........a.",
      ".aa......aa.",
      "..a..pp..a..",
      ".sppkppkpps.",
      "..ppkppkcp..",
      "..pppppppp..",
      "..ppccccpp..",
      "...ssssss...",
      "..s.s..s.s..",
      ".s..s..s..s.",
      "............",
    ],
    headY: 2,
    allowedHead: ["sailor", "kelp", "beacon"],
    allowedExpressions: ["wink", "glasses"],
    winkPixels: [
      { x: 7, y: 4, slot: "primary" },
      { x: 7, y: 5, slot: "shade" },
    ],
    glassesPixels: [
      { x: 4, y: 4, slot: "primary" },
      { x: 7, y: 4, slot: "primary" },
      { x: 3, y: 5, slot: "frame" },
      { x: 5, y: 5, slot: "frame" },
      { x: 6, y: 5, slot: "frame" },
      { x: 8, y: 5, slot: "frame" },
    ],
    blushPoints: [
      { x: 3, y: 6 },
      { x: 8, y: 6 },
    ],
  },
  {
    name: "buoy",
    rows: [
      ".....a......",
      ".....f......",
      "...pppppp...",
      "..pffffffp..",
      "..pfkcckfp..",
      "..pfkcckfp..",
      "..pffffffp..",
      "...ssssss...",
      "..sppapppps.",
      "..sppppppps.",
      "...s....s...",
      "............",
    ],
    allowedHead: [],
    allowedExpressions: ["wink"],
    winkPixels: [
      { x: 4, y: 4, slot: "cream" },
      { x: 7, y: 4, slot: "cream" },
      { x: 5, y: 5, slot: "frame" },
      { x: 6, y: 5, slot: "frame" },
    ],
  },
  {
    name: "otter",
    rows: [
      "............",
      "............",
      "..s......s..",
      ".spppppppps.",
      "..pckcckcp..",
      "..pckcckcp..",
      "..pcckkccp..",
      "..spppppps..",
      "..spppppps..",
      "..sppccpps..",
      "...s....s...",
      "............",
    ],
    headY: 2,
    allowedHead: ["kelp", "sailor", "beret", "beacon"],
    allowedExpressions: ["wink", "glasses"],
    winkPixels: [
      { x: 7, y: 4, slot: "cream" },
      { x: 7, y: 5, slot: "shade" },
    ],
    glassesPixels: [
      { x: 4, y: 4, slot: "cream" },
      { x: 7, y: 4, slot: "cream" },
      { x: 3, y: 5, slot: "frame" },
      { x: 5, y: 5, slot: "frame" },
      { x: 6, y: 5, slot: "frame" },
      { x: 8, y: 5, slot: "frame" },
    ],
    blushPoints: [
      { x: 3, y: 6 },
      { x: 8, y: 6 },
    ],
    scarf: [
      { y: 7, xStart: 3, xEnd: 8 },
      { y: 8, xStart: 4, xEnd: 6 },
    ],
  },
  {
    name: "angler",
    rows: [
      "............",
      "....ss......",
      "..a...s.....",
      "......s.....",
      "....pppp....",
      "...pcpppp..s",
      "..ppkpppppss",
      "..ppcccpppss",
      "...sppppss.s",
      "....ssss....",
      "............",
      "............",
    ],
    allowedHead: [],
    allowedExpressions: ["sparkle"],
    sparklePoints: [{ x: 4, y: 5 }],
  },
  {
    name: "whale",
    rows: [
      "....w.w.....",
      ".....w......",
      "............",
      "...pppppp...",
      "..pcpppppp..",
      "..pppppppp..",
      "..ppkppppp.p",
      "..ppppppppp.",
      "..ccccccss..",
      "...cccccs...",
      "............",
      "............",
    ],
    allowedHead: [],
    allowedExpressions: ["sparkle"],
    sparklePoints: [{ x: 4, y: 5 }],
    blushPoints: [{ x: 5, y: 7 }],
  },
  {
    name: "mist",
    rows: [
      "............",
      "............",
      "....pppp....",
      "...pcpppp...",
      "..pppppppp..",
      "..ppkppkpp..",
      ".spppppppps.",
      "..pppppppp..",
      "..pppppppp..",
      "..pspspsps..",
      "..p..p..p...",
      "............",
    ],
    headY: 1,
    allowedHead: ["sailor", "beret", "bucket", "kelp", "beacon"],
    allowedExpressions: ["sparkle", "wink", "glasses"],
    sparklePoints: [
      { x: 4, y: 4 },
      { x: 7, y: 4 },
    ],
    winkPixels: [{ x: 7, y: 5, slot: "shade" }],
    glassesPixels: [
      { x: 3, y: 5, slot: "frame" },
      { x: 5, y: 5, slot: "frame" },
      { x: 6, y: 5, slot: "frame" },
      { x: 8, y: 5, slot: "frame" },
    ],
    blushPoints: [
      { x: 3, y: 6 },
      { x: 8, y: 6 },
    ],
    scarf: [
      { y: 7, xStart: 2, xEnd: 9 },
      { y: 8, xStart: 3, xEnd: 3 },
    ],
  },
];

/**
 * Palette index (`0..7`) for a handle or seed.
 * Matches Pier's original `avatarColor(handle)` hash so existing handle colors never shift.
 */
export function avatarColorIndex(seed: string): number {
  let hash = 0;
  for (const character of seed) {
    hash = (hash * 31 + (character.codePointAt(0) ?? 0)) % 1_000_003;
  }
  return hash % AVATAR_PALETTES.length;
}

/**
 * 32-bit FNV-1a over Unicode code points, domain-separated and independent of
 * `avatarColorIndex` so color palette and critter traits vary independently.
 */
function traitSeedHash(seed: string): number {
  let hash = 0x811c9dc5;
  for (const character of `pier-avatar-v1:${seed}`) {
    hash ^= character.codePointAt(0) ?? 0;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

/** Deterministic 32-bit Mulberry32 PRNG (mirrors directly to UInt32 wrapping math in Swift). */
function createRng(initialState: number): () => number {
  let state = initialState >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return (t ^ (t >>> 14)) >>> 0;
  };
}

function setPixel(grid: MutableGrid, x: number, y: number, slot: AvatarSlot): void {
  if (y < 0 || y >= AVATAR_GRID_SIZE || x < 0 || x >= AVATAR_GRID_SIZE) return;
  const row = grid[y];
  if (row !== undefined) row[x] = slot;
}

function setSpan(grid: MutableGrid, y: number, xStart: number, xEnd: number, slot: AvatarSlot): void {
  for (let x = xStart; x <= xEnd; x += 1) {
    setPixel(grid, x, y, slot);
  }
}

function decodeRows(rows: readonly string[]): MutableGrid {
  return rows.map((row) => Array.from(row, (ch) => CHAR_TO_SLOT[ch] ?? null));
}

function applyHeadgear(grid: MutableGrid, headY: number, headgear: Exclude<AvatarHeadgear, "none">): void {
  switch (headgear) {
    case "sailor":
      setSpan(grid, headY, 4, 7, "white");
      setSpan(grid, headY + 1, 3, 8, "frame");
      break;
    case "beret":
      setPixel(grid, 5, headY - 1, "accent");
      setSpan(grid, headY, 4, 8, "accent");
      setSpan(grid, headY + 1, 4, 7, "frame");
      break;
    case "bucket":
      setSpan(grid, headY - 1, 4, 7, "accent");
      setSpan(grid, headY, 4, 7, "frame");
      setSpan(grid, headY + 1, 2, 9, "accent");
      break;
    case "kelp":
      setPixel(grid, 4, headY - 1, "leaf");
      setPixel(grid, 6, headY - 1, "leaf");
      setPixel(grid, 5, headY, "leaf");
      break;
    case "beacon":
      setPixel(grid, 5, headY - 1, "accent");
      setPixel(grid, 5, headY, "frame");
      break;
  }
}

function applyExpression(grid: MutableGrid, spec: SpeciesSpec, expression: AvatarExpression): void {
  if (expression === "normal") return;
  if (expression === "sparkle" && spec.sparklePoints !== undefined) {
    for (const point of spec.sparklePoints) setPixel(grid, point.x, point.y, "white");
    return;
  }
  if (expression === "wink" && spec.winkPixels !== undefined) {
    for (const pixel of spec.winkPixels) setPixel(grid, pixel.x, pixel.y, pixel.slot);
    return;
  }
  if (expression === "glasses" && spec.glassesPixels !== undefined) {
    for (const pixel of spec.glassesPixels) setPixel(grid, pixel.x, pixel.y, pixel.slot);
  }
}

function flipHorizontal(grid: MutableGrid): MutableGrid {
  return grid.map((row) => row.toReversed());
}

/** Merge adjacent horizontal pixels of the same slot to keep rendered SVG DOM compact. */
export function compressAvatarGrid<Slot extends string = AvatarSlot>(
  grid: readonly (readonly (Slot | null)[])[],
): readonly { readonly x: number; readonly y: number; readonly width: number; readonly slot: Slot }[] {
  const rects: { readonly x: number; readonly y: number; readonly width: number; readonly slot: Slot }[] = [];
  for (let y = 0; y < grid.length; y += 1) {
    const row = grid[y];
    if (row === undefined) continue;
    let x = 0;
    while (x < row.length) {
      const slot = row[x] ?? null;
      if (slot === null) {
        x += 1;
        continue;
      }
      let end = x + 1;
      while (end < row.length && row[end] === slot) end += 1;
      rects.push({ x, y, width: end - x, slot });
      x = end;
    }
  }
  return rects;
}

/** Generate the deterministic 12×12 Harbour Critter avatar for `seed` (typically an agent handle). */
export function generatePixelAvatar(seed: string): PixelAvatar {
  const paletteIndex = avatarColorIndex(seed);
  const palette = AVATAR_PALETTES[paletteIndex]?.name ?? AVATAR_PALETTE_NAMES[0];
  const next = createRng(traitSeedHash(seed));

  const spec = SPECIES_SPECS[next() % SPECIES_SPECS.length] ?? DEFAULT_SPECIES;
  const flipped = (next() & 1) === 1;

  const accessoryRoll = next() % 100;
  let headgear: AvatarHeadgear = "none";
  let scarf = false;

  // Keep ~35% of avatars unadorned so the set stays quiet and uncrowded.
  if (accessoryRoll >= 35) {
    const wantHead = accessoryRoll < 75 || accessoryRoll >= 90;
    const wantScarf = accessoryRoll >= 75;
    if (wantHead && spec.allowedHead.length > 0 && spec.headY !== undefined) {
      headgear = spec.allowedHead[next() % spec.allowedHead.length] ?? "none";
    }
    if (wantScarf && spec.scarf !== undefined) {
      scarf = true;
    }
  }

  let expression: AvatarExpression = "normal";
  if (spec.allowedExpressions.length > 0 && next() % 100 >= 55) {
    expression = spec.allowedExpressions[next() % spec.allowedExpressions.length] ?? "normal";
  }

  const blush = spec.blushPoints !== undefined && next() % 100 < 45;

  let grid = decodeRows(spec.rows);

  applyExpression(grid, spec, expression);

  if (blush && spec.blushPoints !== undefined) {
    for (const point of spec.blushPoints) setPixel(grid, point.x, point.y, "blush");
  }

  if (headgear !== "none" && spec.headY !== undefined) {
    applyHeadgear(grid, spec.headY, headgear);
  }

  if (scarf && spec.scarf !== undefined) {
    for (const span of spec.scarf) setSpan(grid, span.y, span.xStart, span.xEnd, "accent");
  }

  if (flipped) {
    grid = flipHorizontal(grid);
  }

  return {
    seed,
    size: AVATAR_GRID_SIZE,
    paletteIndex,
    palette,
    species: spec.name,
    flipped,
    headgear,
    scarf,
    expression,
    blush,
    grid,
    rects: compressAvatarGrid(grid),
  };
}

// ── Human Pixel Avatars ("Porthole Crew", style H-1a) ────────────────────────

/** Maximum length of a user-chosen `avatar_seed`. Null falls back to `actor.handle`. */
export const MAX_AVATAR_SEED_LENGTH = 64;

/** True when `seed` is a trimmed, single-line string within `MAX_AVATAR_SEED_LENGTH` and free of control characters. */
export function isValidAvatarSeed(seed: string): boolean {
  if (seed.length === 0 || seed.length > MAX_AVATAR_SEED_LENGTH) return false;
  if (seed.trim() !== seed) return false;
  for (const ch of seed) {
    const code = ch.codePointAt(0) ?? 0;
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return false;
  }
  return true;
}

/** Resolves the effective deterministic seed for an actor: explicit `avatarSeed` when non-empty, else `handle`. */
export function effectiveAvatarSeed(handle: string, avatarSeed?: string | null): string {
  const trimmed = avatarSeed?.trim();
  return trimmed !== undefined && trimmed.length > 0 ? trimmed : handle;
}

/** Nine neutral/harbour hair and headwear silhouettes for human bust portraits. */
export const HUMAN_AVATAR_HAIR_STYLES = [
  "parted",
  "beanie",
  "cap",
  "bob",
  "curly",
  "bun",
  "beret",
  "bucket",
  "hood",
] as const;
export type HumanAvatarHairStyle = (typeof HUMAN_AVATAR_HAIR_STYLES)[number];

/** Four harbour-themed outfits anchored flush to the bottom edge of the circular porthole. */
export const HUMAN_AVATAR_OUTFITS = [
  "breton",
  "collar",
  "scarf",
  "turtleneck",
] as const;
export type HumanAvatarOutfit = (typeof HUMAN_AVATAR_OUTFITS)[number];

export const HUMAN_AVATAR_EXPRESSIONS = ["normal", "glasses", "wink"] as const;
export type HumanAvatarExpression = (typeof HUMAN_AVATAR_EXPRESSIONS)[number];

/** Semantic pixel slots for H-1a human portraits, mapped to light/dark CSS tokens. */
export const HUMAN_AVATAR_SLOTS = [
  "skin",
  "skinShade",
  "hair",
  "hairHi",
  "glassesRim",
  "ink",
  "cream",
  "accent",
  "blush",
  "coat",
  "coatTrim",
] as const;
export type HumanAvatarSlot = (typeof HUMAN_AVATAR_SLOTS)[number];

export interface HumanAvatarPaletteColors {
  readonly bg: string;
  readonly skin: string;
  readonly skinShade: string;
  readonly hair: string;
  readonly hairHi: string;
  readonly glassesRim: string;
  readonly ink: string;
  readonly cream: string;
  readonly accent: string;
  readonly blush: string;
  readonly coat: string;
  readonly coatTrim: string;
}

export interface HumanAvatarPalette {
  readonly name: AvatarPaletteName;
  readonly light: HumanAvatarPaletteColors;
  readonly dark: HumanAvatarPaletteColors;
}

/** Lifted mid-deep dark circle grounds so dark hair and warm skin both read crisply in dark mode. */
const DARK_HUMAN_CIRCLE_BG: Readonly<Record<AvatarPaletteName, string>> = {
  sky: "#2f6b91",
  orange: "#b5562c",
  emerald: "#2b7a5b",
  amber: "#b57724",
  rose: "#a84156",
  teal: "#277e85",
  lime: "#638534",
  stone: "#5f6a7d",
};

const HUMAN_SHARED_LIGHT = {
  skin: "#f6e5cf",
  skinShade: "#dbb794",
  hair: "#1a202a",
  hairHi: "#475264",
  glassesRim: "#5c6a7d",
  ink: "#151a22",
  cream: "#faf6ee",
  coatTrim: "rgba(250, 246, 238, 0.45)",
} as const;

const HUMAN_SHARED_DARK = {
  skin: "#f2dcc2",
  skinShade: "#cba37d",
  hair: "#1a202a",
  hairHi: "#475264",
  glassesRim: "#5c6a7d",
  ink: "#151a22",
  cream: "#faf6ee",
  coatTrim: "rgba(250, 246, 238, 0.45)",
} as const;

/**
 * Light and dark color tables for H-1a human porthole avatars, matching AVATAR_PALETTES.
 * Kept in lockstep with `[data-human-avatar-palette]` tokens in `packages/web/src/index.css`.
 */
export const HUMAN_AVATAR_PALETTES: readonly HumanAvatarPalette[] = AVATAR_PALETTES.map((palette) => ({
  name: palette.name,
  light: {
    ...HUMAN_SHARED_LIGHT,
    bg: palette.light.primary,
    accent: palette.light.accent,
    blush: palette.light.blush,
    coat: palette.light.shade,
  },
  dark: {
    ...HUMAN_SHARED_DARK,
    bg: DARK_HUMAN_CIRCLE_BG[palette.name],
    accent: palette.dark.accent,
    blush: palette.dark.blush,
    coat: palette.dark.bg,
  },
}));

export interface HumanAvatarRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly slot: HumanAvatarSlot;
}

export interface HumanPixelAvatar {
  readonly seed: string;
  readonly size: typeof AVATAR_GRID_SIZE;
  readonly paletteIndex: number;
  readonly palette: AvatarPaletteName;
  readonly hair: HumanAvatarHairStyle;
  readonly outfit: HumanAvatarOutfit;
  readonly flipped: boolean;
  readonly expression: HumanAvatarExpression;
  readonly blush: boolean;
  /** Row-major 12×12 matrix (`grid[y][x]`), `null` for transparent disc background. */
  readonly grid: readonly (readonly (HumanAvatarSlot | null)[])[];
  /** Horizontal run-length encoded rectangles covering rows `0..11`. */
  readonly rects: readonly HumanAvatarRect[];
  /** Row `11` repeated at `y = 12` so 28px (`viewBox="-1 -1 14 14"`) keeps shoulders flush to the circular edge. */
  readonly bottomBleedRects: readonly HumanAvatarRect[];
}

type HumanCell = HumanAvatarSlot | null;
type MutableHumanGrid = HumanCell[][];

interface HumanHairSpec {
  readonly name: HumanAvatarHairStyle;
  readonly rows: readonly string[];
}

interface HumanOutfitSpec {
  readonly name: HumanAvatarOutfit;
  readonly rows: readonly string[];
}

const DEFAULT_HUMAN_HAIR: HumanHairSpec = {
  name: "parted",
  rows: [
    "............",
    "............",
    "...HhHHHH...",
    "..HHHHHHHH..",
    "..HHH....H..",
    "..H......H..",
    "............",
  ],
};

const HUMAN_HAIR_SPECS: readonly HumanHairSpec[] = [
  DEFAULT_HUMAN_HAIR,
  {
    name: "beanie",
    rows: [
      "............",
      "....AAAA....",
      "..AAAAAAAA..",
      "..HHHHHHHH..",
      "..H......H..",
      "............",
      "............",
    ],
  },
  {
    name: "cap",
    rows: [
      "............",
      "....HHHH....",
      "...HHAAHH...",
      "..HHHHHHHHH.",
      "..H.........",
      "............",
      "............",
    ],
  },
  {
    name: "bob",
    rows: [
      "............",
      "............",
      "...HhHHHH...",
      "..HHHHHHHH..",
      "..HH....HH..",
      "..H......H..",
      "..H......H..",
      "..HH....HH..",
    ],
  },
  {
    name: "curly",
    rows: [
      "............",
      "...HH..HH...",
      "..HhHHHHHH..",
      ".HHHHHHHHHH.",
      ".HH......HH.",
      "..H......H..",
      "..H......H..",
    ],
  },
  {
    name: "bun",
    rows: [
      ".....HH.....",
      "....HhHH....",
      "...HHHHHH...",
      "..HHHHHHHH..",
      "..H......H..",
      "..H......H..",
      "............",
    ],
  },
  {
    name: "beret",
    rows: [
      ".....AA.....",
      "..AAAAAAAA..",
      "..AAAAAAAA..",
      "...HHHHHH...",
      "..H......H..",
      "............",
      "............",
    ],
  },
  {
    name: "bucket",
    rows: [
      "............",
      "....AAAA....",
      "...AAHHAA...",
      ".AAAAAAAAAA.",
      "..H......H..",
      "............",
      "............",
    ],
  },
  {
    name: "hood",
    rows: [
      "............",
      "...AAAAAA...",
      "..AAHHHHAA..",
      "..AH....HA..",
      ".AH......HA.",
      ".AH......HA.",
      ".AA......AA.",
      ".AAA....AAA.",
    ],
  },
];

const DEFAULT_HUMAN_OUTFIT: HumanOutfitSpec = {
  name: "breton",
  rows: [
    "....WddW....",
    "..WWWWWWWW..",
    ".CCCCCCCCCC.",
    ".WWWWWWWWWW.",
  ],
};

const HUMAN_OUTFIT_SPECS: readonly HumanOutfitSpec[] = [
  DEFAULT_HUMAN_OUTFIT,
  {
    name: "collar",
    rows: [
      "....WddW....",
      "..CCWCCWCC..",
      ".CCCCCCCCCC.",
      ".CCCCCCCCCC.",
    ],
  },
  {
    name: "scarf",
    rows: [
      "...AAAAAA...",
      "..CCAAAACC..",
      ".CCCCCCACCC.",
      ".CCCCCCCCCC.",
    ],
  },
  {
    name: "turtleneck",
    rows: [
      "....CCCC....",
      "..CCCCCCCC..",
      ".CCCTTTCCTC.",
      ".CCCCCCCCCC.",
    ],
  },
];

const HUMAN_BASE_FACE_ROWS: readonly string[] = [
  "............",
  "............",
  "............",
  "............",
  "...SSSSSS...",
  "...SESSES...",
  "...SSSSSS...",
  "....SSSS....",
  ".....dd.....",
];

const HEADWEAR_NO_SCARF: ReadonlySet<HumanAvatarHairStyle> = new Set([
  "hood",
  "beanie",
  "beret",
  "bucket",
]);

/** Domain-separated 32-bit FNV-1a hash for H-1a human portrait traits (`h1:<seed>`). */
function humanTraitSeedHash(seed: string): number {
  let hash = 0x811c9dc5;
  for (const character of `h1:${seed}`) {
    hash ^= character.codePointAt(0) ?? 0;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

function setHumanPixel(grid: MutableHumanGrid, x: number, y: number, slot: HumanAvatarSlot): void {
  if (y < 0 || y >= AVATAR_GRID_SIZE || x < 0 || x >= AVATAR_GRID_SIZE) return;
  const row = grid[y];
  if (row !== undefined) row[x] = slot;
}

function overlayHumanRows(
  grid: MutableHumanGrid,
  rows: readonly string[],
  map: Readonly<Record<string, HumanAvatarSlot>>,
  yOffset = 0,
): void {
  for (let y = 0; y < rows.length; y += 1) {
    const row = rows[y];
    if (row === undefined) continue;
    for (let x = 0; x < row.length; x += 1) {
      const ch = row[x];
      if (ch === undefined || ch === "." || ch === " ") continue;
      const slot = map[ch];
      if (slot !== undefined) setHumanPixel(grid, x, y + yOffset, slot);
    }
  }
}

/** Generate the deterministic 12×12 Porthole Crew (H-1a) avatar for a human seed (or handle). */
export function generateHumanPixelAvatar(seed: string): HumanPixelAvatar {
  const paletteIndex = avatarColorIndex(seed);
  const palette = AVATAR_PALETTES[paletteIndex]?.name ?? AVATAR_PALETTE_NAMES[0];
  const next = createRng(humanTraitSeedHash(seed));

  const hair = HUMAN_HAIR_SPECS[next() % HUMAN_HAIR_SPECS.length] ?? DEFAULT_HUMAN_HAIR;
  const rolledOutfit = HUMAN_OUTFIT_SPECS[next() % HUMAN_OUTFIT_SPECS.length] ?? DEFAULT_HUMAN_OUTFIT;
  const flipped = (next() & 1) === 1;
  const exprRoll = next() % 100;
  const expression: HumanAvatarExpression = exprRoll < 55 ? "normal" : exprRoll < 78 ? "glasses" : "wink";
  const blush = next() % 100 < 55;

  // Avoid visual clutter when pairing a thick scarf with bulky headwear or a hood.
  const outfit =
    rolledOutfit.name === "scarf" && HEADWEAR_NO_SCARF.has(hair.name)
      ? DEFAULT_HUMAN_OUTFIT
      : rolledOutfit;

  let grid: MutableHumanGrid = Array.from({ length: AVATAR_GRID_SIZE }, () =>
    Array.from({ length: AVATAR_GRID_SIZE }, () => null),
  );

  // Base face (y=4..7) + neck (y=8)
  overlayHumanRows(grid, HUMAN_BASE_FACE_ROWS, { S: "skin", d: "skinShade", E: "ink" });

  // Outfit (y=8..11)
  overlayHumanRows(
    grid,
    outfit.rows,
    { C: "coat", W: "cream", A: "accent", T: "coatTrim", d: "skinShade" },
    8,
  );

  // Hair / headwear overlay (y=0..7)
  overlayHumanRows(grid, hair.rows, { H: "hair", h: "hairHi", A: "accent", W: "cream" }, 0);

  // Ribbed knit cuff dots on beanie
  if (hair.name === "beanie") {
    setHumanPixel(grid, 3, 3, "hairHi");
    setHumanPixel(grid, 5, 3, "hairHi");
    setHumanPixel(grid, 7, 3, "hairHi");
    setHumanPixel(grid, 9, 3, "hairHi");
  }

  // Parka hood collar & drawstrings
  if (hair.name === "hood") {
    setHumanPixel(grid, 2, 8, "accent");
    setHumanPixel(grid, 3, 8, "accent");
    setHumanPixel(grid, 8, 8, "accent");
    setHumanPixel(grid, 9, 8, "accent");
    setHumanPixel(grid, 4, 9, "cream");
    setHumanPixel(grid, 7, 9, "cream");
  }

  // Expressions
  if (expression === "wink") {
    setHumanPixel(grid, 7, 5, "skinShade");
  } else if (expression === "glasses") {
    setHumanPixel(grid, 3, 5, "glassesRim");
    setHumanPixel(grid, 4, 5, "ink");
    setHumanPixel(grid, 5, 5, "glassesRim");
    setHumanPixel(grid, 6, 5, "glassesRim");
    setHumanPixel(grid, 7, 5, "ink");
    setHumanPixel(grid, 8, 5, "glassesRim");
  }

  if (blush) {
    setHumanPixel(grid, 3, 6, "blush");
    setHumanPixel(grid, 8, 6, "blush");
  }

  if (flipped) {
    grid = grid.map((row) => row.toReversed());
  }

  const rects = compressAvatarGrid(grid);
  const bottomRow = grid[AVATAR_GRID_SIZE - 1];
  const bottomBleedRects: readonly HumanAvatarRect[] =
    bottomRow === undefined
      ? []
      : compressAvatarGrid([bottomRow]).map((rect) => ({ ...rect, y: AVATAR_GRID_SIZE }));

  return {
    seed,
    size: AVATAR_GRID_SIZE,
    paletteIndex,
    palette,
    hair: hair.name,
    outfit: outfit.name,
    flipped,
    expression,
    blush,
    grid,
    rects,
    bottomBleedRects,
  };
}
