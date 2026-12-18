import { describe, expect, it } from "vitest";

import { BACKGROUND_OUTPUT_LIMITS } from "@pier/shared/protocol";

import { tailOf } from "./outputTail.ts";

const ESC = "\u001B";

describe("the end of a log", () => {
  it("holds the last lines asked for, and says whether there was more", () => {
    expect(tailOf("one\ntwo\nthree\n", true, 2)).toEqual({ lines: ["two", "three"], truncated: true });
    expect(tailOf("one\ntwo\nthree", true, 3)).toEqual({ lines: ["one", "two", "three"], truncated: false });
    expect(tailOf("", true, 1)).toEqual({ lines: [], truncated: false });
    expect(tailOf("\n \n", true, 5)).toEqual({ lines: [], truncated: false });
    // Blank lines at the end are no news; those between others are kept.
    expect(tailOf("one\n\ntwo\n\n\n", true, 3)).toEqual({ lines: ["one", "", "two"], truncated: false });
  });

  it("leaves out the line whose start was not read, unless it is all there is", () => {
    expect(tailOf("rest of a line\nwhole\n", false, 5)).toEqual({ lines: ["whole"], truncated: true });
    expect(tailOf("12%\r57%\r98%", false, 1)).toEqual({ lines: ["98%"], truncated: true });
  });

  it("is plain text: no colors, titles, links or control characters, and a redrawn line as drawn last", () => {
    expect(tailOf(`${ESC}[32m  INFO${ESC}[0m Build ${ESC}[1;4mapp${ESC}[m\r\n`, true, 1).lines).toEqual(["  INFO Build app"]);
    expect(tailOf(`${ESC}]0;title\u0007${ESC}]8;;https://example.com${ESC}\\link${ESC}]8;;${ESC}\\\n`, true, 1).lines).toEqual(["link"]);
    expect(tailOf(`10%\r${ESC}[K50%\r${ESC}[2K`, true, 1).lines).toEqual(["50%"]);
    expect(tailOf("a\u0000b\u202Ec\td\n", true, 1).lines).toEqual(["abc\td"]);
    expect(tailOf("部署完成 ✅\n", true, 1).lines).toEqual(["部署完成 ✅"]);
  });

  it("stays within an answer's limits", () => {
    const { lines } = tailOf(`${"x".repeat(5_000)}\n`, true, 1);
    expect(lines[0]).toBe(`${"x".repeat(BACKGROUND_OUTPUT_LIMITS.lineLength)}…`);
    const full = tailOf(Array.from({ length: 300 }, (_, index) => `${index} ${"界".repeat(400)}`).join("\n"), true, 200);
    expect(full.truncated).toBe(true);
    expect(Buffer.byteLength(full.lines.join("\n"))).toBeLessThanOrEqual(BACKGROUND_OUTPUT_LIMITS.bytes);
    expect(full.lines.at(-1)?.startsWith("299 ")).toBe(true);
  });
});
