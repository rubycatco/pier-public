import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

const README = "# Pier spec\n\n<!-- export.ts writes this -->\nBy hand, with v0.1.0.\n<!-- up to here -->\n\nThe rest.\n";

describe("the export of the public spec", () => {
  let work: string;
  let checkout: string;
  const file = (name: string): string => path.join(checkout, name);
  /** As it runs in a public release, whose tree has a version. */
  const run = (version: string): string => {
    writeFileSync(path.join(work, "release/manifest.json"), JSON.stringify({ build: { version } }));
    return execFileSync(process.execPath, [path.join(work, "packages/server/spec/export.ts"), checkout], { encoding: "utf8" });
  };

  beforeAll(() => {
    work = mkdtempSync(path.join(tmpdir(), "pier-spec-export-"));
    checkout = path.join(work, "checkout");
    cpSync(fileURLToPath(new URL("../packages/server/spec", import.meta.url)), path.join(work, "packages/server/spec"), { recursive: true });
    for (const directory of ["release", "checkout/.git", "checkout/checks/scenarios"]) mkdirSync(path.join(work, directory), { recursive: true });
    writeFileSync(file("README.md"), README);
  });
  afterAll(() => rmSync(work, { recursive: true, force: true }));

  it("brings every text over, and leaves no link between them dead", () => {
    expect(run("v0.2.0")).toMatch(/^Follow Pier v0\.2\.0\n\n- SPEC\.md: /);
    const texts = [...readdirSync(checkout), "checks/DRIVER.md"].filter((name) => name.endsWith(".md") && name !== "README.md");
    const dead = texts.flatMap((name) => [...readFileSync(file(name), "utf8").matchAll(/\]\((?!https?:|#)([^)#\s]+)/g)].map((link) => path.join(path.dirname(name), link[1] ?? "")).filter((target) => !existsSync(file(target))));
    expect(dead).toEqual([]);
  });

  it("says in the README with which version they last changed", () => {
    const readme = readFileSync(file("README.md"), "utf8");
    expect(readme).toMatch(/last changed with \[Pier v0\.2\.0\].* passes .*\d+ checks/);
    expect(readme).toMatch(/^# Pier spec\n[^]*\nThe rest\.\n$/);
    expect(run("v0.3.0")).toBe("");
    expect(readFileSync(file("README.md"), "utf8")).toBe(readme);
  });

  it("names the sections and the checks that changed", () => {
    writeFileSync(file("TASKS.md"), readFileSync(file("TASKS.md"), "utf8").replace(/^## 4\. .*\n/m, "$&\nAn old sentence.\n"));
    const group = readdirSync(file("checks/scenarios"))[0] ?? "";
    const [first, ...rest] = JSON.parse(readFileSync(file(`checks/scenarios/${group}`), "utf8")) as { name: string }[];
    writeFileSync(file(`checks/scenarios/${group}`), JSON.stringify([{ ...first, name: "An old check" }, ...rest]));
    expect(run("v0.3.0").trim().split("\n")).toEqual(["Follow Pier v0.3.0", "", expect.stringMatching(/^- TASKS\.md: 4\. /), `- New check: ${first?.name}`, "- Dropped check: An old check"]);
    expect(readFileSync(file("README.md"), "utf8")).toContain("[Pier v0.3.0]");
  });
});
