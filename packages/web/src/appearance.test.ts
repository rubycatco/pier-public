import { afterEach, describe, expect, it, vi } from "vitest";

import { readAppearance } from "./appearance.ts";

describe("the browser's saved appearance", () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    ["dark", "dark"],
    ["light", "light"],
    [null, "system"],
    ["system", "system"],
    ["letterpress", "system"],
  ])("reads %s as %s", (value, expected) => {
    const getItem = vi.fn(() => value);
    vi.stubGlobal("localStorage", { getItem });
    expect(readAppearance()).toBe(expected);
    expect(getItem).toHaveBeenCalledWith("pier.appearance");
  });

  it("uses the system when reading the preference fails", () => {
    vi.stubGlobal("localStorage", { getItem() { throw new Error("Unavailable"); } });
    expect(readAppearance()).toBe("system");
  });
});
