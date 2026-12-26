import { readFileSync } from "node:fs";

import {
  AGENT_PORTRAITS,
  CAT_PORTRAITS,
  DINER_PORTRAITS,
  HUMAN_PORTRAITS,
  NIGHT_WATCH_PORTRAITS,
  TIDEPOOL_PORTRAITS,
  WOODLAND_POST_PORTRAITS,
  WORKSHOP_PORTRAITS,
} from "@pier/shared/protocol";
import { describe, expect, it } from "vitest";

import { PORTRAIT_NAMES } from "./portraitNames.ts";
import { portraitFor } from "./portraits.ts";

describe("fixed portraits", () => {
  it("ships twelve different drawings per group with labels and an offline style for each", () => {
    const css = readFileSync(new URL("./portraits.css", import.meta.url), "utf8");
    const agents = [
      CAT_PORTRAITS, TIDEPOOL_PORTRAITS, WORKSHOP_PORTRAITS,
      WOODLAND_POST_PORTRAITS, DINER_PORTRAITS, NIGHT_WATCH_PORTRAITS,
    ];
    for (const group of [...agents, HUMAN_PORTRAITS]) expect(group).toHaveLength(12);
    expect(AGENT_PORTRAITS).toEqual(agents.flat());
    const drawings = [...AGENT_PORTRAITS, ...HUMAN_PORTRAITS].map((id) => {
      const file = `./portraits/${id.slice(5)}.svg`;
      expect(css).toContain(`[data-portrait="${id}"] { background-image: url("${file}?inline"); }`);
      expect(PORTRAIT_NAMES[id]).toBeTruthy();
      return readFileSync(new URL(file, import.meta.url), "utf8");
    });
    expect(new Set(drawings).size).toBe(drawings.length);
  });

  it("uses the same crew as the website and assigns newcomers a stable cat", () => {
    expect(portraitFor("you", false)).toBe("pier:blue-cap");
    for (const handle of ["pick", "bighead", "tibo", "scout"]) {
      expect(portraitFor(handle, true)).toBe(`pier:${handle}`);
    }
    const cats = new Set(Array.from({ length: 100 }, (_, i) => portraitFor(`new-${i}`, true)));
    expect(cats).toEqual(new Set(CAT_PORTRAITS));
    // Even a handle that matches a new portrait keeps the cat it had before.
    expect(portraitFor("new-1", true)).toBe("pier:calico");
    expect(portraitFor("otter", true, null)).toBe("pier:bell");
    expect(portraitFor("tape", true)).toBe("pier:captain");
    expect(portraitFor("fox", true)).toBe("pier:diver");
    expect(portraitFor("toast", true)).toBe("pier:shades");
    expect(portraitFor("saturn", true)).toBe("pier:diver");
  });

  it("honors a saved portrait from the right collection and falls back for legacy seeds", () => {
    for (const id of HUMAN_PORTRAITS) expect(portraitFor("ada", false, id)).toBe(id);
    for (const id of AGENT_PORTRAITS) expect(portraitFor("pick", true, id)).toBe(id);
    for (const old of [undefined, null, "old choice", "pier:pick", "pier:otter", "pier:tape", "toString"]) {
      expect(portraitFor("ada", false, old)).toBe("pier:blue-cap");
    }
    expect(portraitFor("pick", true, "pier:yellow-hat")).toBe("pier:pick");
  });
});
