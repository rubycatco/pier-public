import type { DocResponse } from "@pier/shared/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";

import { connect } from "./api.ts";
import { docCommand } from "./doc.ts";

const archived = (ref: string): Response => Response.json({ doc: { ref, title: `Doc ${ref}`, status: "archived" } } as unknown as DocResponse);
const refused = (status: number, code: string, message: string): Response => Response.json({ error: { code, message } }, { status });

/** Runs `pier doc archive` against a server that gives these answers in turn; what it printed, as text and as JSON. */
async function archive(refs: readonly string[], answers: readonly (() => Response | Promise<Response>)[]) {
  const left = [...answers];
  vi.stubGlobal("fetch", async () => {
    const next = left.shift();
    if (next === undefined) return expect.unreachable("asked for more than was answered");
    return next();
  });
  let text = "";
  let json: unknown;
  const env = { PIER_URL: "http://127.0.0.1:1", PIER_TOKEN: "t" };
  const code = await docCommand(
    {
      client: connect(env),
      env,
      show: (response, asText) => {
        json = response;
        text = asText(response);
      },
    },
    ["archive", ...refs],
  );
  return { code, lines: text.split("\n"), json };
}

describe("changing several Docs at once", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("does not say a Doc was left unchanged when the answer about it was lost, and says where to look", async () => {
    const { code, lines, json } = await archive(
      ["D-1", "D-2", "D-3"],
      [
        () => archived("D-1"),
        () => refused(502, "SERVER_UNREACHABLE", "The Pier server cannot be reached."),
        () => refused(404, "NOT_FOUND", "There is no D-3."),
      ],
    );
    expect(lines).toEqual([
      "D-1  archived  Doc D-1",
      "D-2  not known whether it changed: The Pier server cannot be reached. Look before you try again: pier doc show D-2",
      "D-3  not changed: There is no D-3.",
    ]);
    expect(json).toEqual({
      results: [
        { ref: "D-1", doc: expect.objectContaining({ ref: "D-1" }) },
        { ref: "D-2", error: "The Pier server cannot be reached.", answer_lost: true },
        { ref: "D-3", error: "There is no D-3." },
      ],
    });
    expect(code).toBe(1);
  });

  it("still lists what was done when a connection breaks, and goes on with the rest", async () => {
    const { code, lines } = await archive(
      ["D-1", "d-2", "D-3", "D-4"],
      [
        () => archived("D-1"),
        () => Promise.reject(new TypeError("fetch failed", { cause: { code: "UND_ERR_SOCKET" } })),
        () => Promise.reject(new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } })),
        () => archived("D-4"),
      ],
    );
    expect(lines).toHaveLength(4);
    expect(lines[0]).toBe("D-1  archived  Doc D-1");
    expect(lines[1]).toMatch(/^D-2 {2}not known whether it changed: Cannot reach Pier at .* pier doc show D-2$/);
    // Nothing left this machine, so nothing changed.
    expect(lines[2]).toMatch(/^D-3 {2}not changed: Cannot reach Pier at /);
    expect(lines[3]).toBe("D-4  archived  Doc D-4");
    expect(code).toBe(1);
  });

  it("takes an answer of success that cannot be read for one that was lost", async () => {
    const { lines } = await archive(["D-1"], [() => new Response('{"doc":', { status: 200 })]);
    expect(lines[0]).toMatch(/^D-1 {2}not known whether it changed: .*not JSON\. Look before you try again: pier doc show D-1$/);
  });
});
