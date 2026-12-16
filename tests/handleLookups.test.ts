/**
 * Finding an actor by handle goes through `actorNamed` / `actorsNamed` (packages/server/src/actors/handles.ts), so that a
 * renamed agent's old handle still names it. Checked by scanning the server's source: a plain comparison of
 * `actors.handle` with a value, in a query, would find nobody by an old handle. Ordering and selecting by it are fine.
 */

import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SERVER_SRC = join(ROOT, "packages/server/src");
const HOME = "packages/server/src/actors/handles.ts";

const PLAIN_LOOKUP = /\b(?:eq|ne|inArray|notInArray|like|ilike)\(\s*actors\.handle\s*,|"actors"\."handle"\s*(?:=|IN\b|<>)/;

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return entry.name.endsWith(".ts") && !entry.name.includes(".test.") && entry.name !== "testing.ts" ? [path] : [];
  });
}

describe("finding actors by handle", () => {
  it("goes through actorNamed or actorsNamed everywhere but in actors/handles.ts", () => {
    const offenders = sourceFiles(SERVER_SRC)
      .map((path) => ({ path: relative(ROOT, path).split(sep).join("/"), source: readFileSync(path, "utf8") }))
      .filter(({ path }) => path !== HOME)
      .flatMap(({ path, source }) =>
        source.split("\n").flatMap((line, index) => (PLAIN_LOOKUP.test(line) ? [`${path}:${index + 1}: ${line.trim()}`] : [])),
      );
    expect(offenders).toEqual([]);
  });

  it("is what the pattern catches", () => {
    expect(PLAIN_LOOKUP.test("where(eq(actors.handle, handle))")).toBe(true);
    expect(PLAIN_LOOKUP.test("where(inArray(actors.handle, [...handles]))")).toBe(true);
    expect(PLAIN_LOOKUP.test(`WHERE "actors"."handle" = $1`)).toBe(true);
    expect(PLAIN_LOOKUP.test("orderBy(asc(actors.handle))")).toBe(false);
    expect(PLAIN_LOOKUP.test("select({ handle: actors.handle })")).toBe(false);
  });
});
