import { describe, expect, it } from "vitest";

import { isValidAvatarSeed, MAX_AVATAR_SEED_LENGTH } from "./protocol/avatar.ts";

describe("avatar seed validation", () => {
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
});
