import { globSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { expect, it } from "vitest";

const root = fileURLToPath(new URL("..", import.meta.url));

it("keeps browser startup and builds out of individual web suites", () => {
  const suites = globSync(["tests/web*.test.ts", "tests/web/**/*.test.ts"], { cwd: root });
  expect(suites.length).toBeGreaterThan(0);
  for (const path of suites) {
    const source = readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
    expect(source, `${path} should use the shared web fixture.`).not.toMatch(
      /["'`](?:node:)?child_process["'`]|["'`](?:@pier\/web|vite(?:\/[^"'`]*)?)["'`]|\bvite\s+build\b|\bwebkit\.launch\s*\(|\bcreatePgliteDatabase\s*\(/,
    );
  }
});

it("puts additional browser scenarios in their area suites", () => {
  const source = readFileSync(new URL("./webMobileViewport.test.ts", import.meta.url), "utf8");
  const cases = source.match(/^\s*(?:it|test|webTest)(?:\.(?:skip|only|todo|fails|each|for|concurrent|skipIf|runIf))*\s*\(/gm) ?? [];
  expect(cases.length, "Add the case to its UI area.").toBeLessThanOrEqual(14);
  expect(source.trimEnd().split("\n").length, "Keep additional flows in their UI areas.").toBeLessThanOrEqual(3380);
});
