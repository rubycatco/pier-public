import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { expect, it } from "vitest";

import { component, controlContext, scan, stylesheet, type Finding } from "./styleBoundaries.ts";
import { CONTROL_OVERRIDES, OFF_SCALE } from "./styleExceptions.ts";

const repo = fileURLToPath(new URL("..", import.meta.url));
const root = join(repo, "packages/web/src");
const shared = () => controlContext((path) => readFileSync(join(root, path), "utf8"));
const keys = (findings: Finding[], rule: Finding["rule"]) => findings.filter((f) => f.rule === rule).map((f) => f.key);
const controls = (findings: Finding[]) =>
  findings.filter((f) => f.rule === "control").toSorted((a, b) => a.line - b.line).map((f) => `${f.line} ${f.key}`);

/** What a scan found beyond the registered exceptions, with file and lines, and exceptions no longer used. */
function problems(found: ReadonlyMap<string, Finding[]>, rule: Finding["rule"], registered: Readonly<Record<string, readonly string[]>>) {
  const result: string[] = [];
  for (const [file, findings] of found) {
    const allowed = new Map<string, number>();
    for (const key of registered[file] ?? []) allowed.set(key, (allowed.get(key) ?? 0) + 1);
    const lines = new Map<string, number[]>();
    for (const f of findings) if (f.rule === rule) lines.set(f.key, [...(lines.get(f.key) ?? []), f.line]);
    for (const [key, at] of lines) {
      const n = allowed.get(key) ?? 0;
      allowed.delete(key);
      if (at.length > n) result.push(`${file}:${at.join(",")} ${key}${n ? ` (${at.length} here, ${n} registered)` : ""}`);
      if (at.length < n) result.push(`${file}: remove ${n - at.length} of the exceptions ${JSON.stringify(key)}`);
    }
    for (const [key, n] of allowed) result.push(`${file}: remove ${n} of the exceptions ${JSON.stringify(key)}`);
  }
  for (const file of Object.keys(registered)) if (!found.has(file)) result.push(`${file}: remove the exceptions of a deleted file`);
  return result;
}

/** Findings that the target branch did not have in that file, or had fewer times. A file git sees as moved keeps its own. */
function addedSince(base: ReadonlyMap<string, Finding[]>, current: ReadonlyMap<string, Finding[]>, moved: ReadonlyMap<string, string>) {
  const result: string[] = [];
  for (const [file, findings] of current) {
    const before = new Map<string, number>();
    for (const f of base.get(moved.get(file) ?? file) ?? []) before.set(`${f.rule} ${f.key}`, (before.get(`${f.rule} ${f.key}`) ?? 0) + 1);
    const lines = new Map<string, number[]>();
    for (const f of findings) lines.set(`${f.rule} ${f.key}`, [...(lines.get(`${f.rule} ${f.key}`) ?? []), f.line]);
    for (const [key, at] of lines) {
      const n = before.get(key) ?? 0;
      if (at.length > n) result.push(`${file}:${at.join(",")} ${key}${n ? ` (${at.length} here, ${n} on the target branch)` : ""}`);
    }
  }
  return result;
}

const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

/** The commit this change goes onto: on a pull request the first parent of the merge commit CI checks out, on a push the previous head. */
function targetBranch(): string | undefined {
  try {
    if (process.env.GITHUB_EVENT_NAME === "pull_request") {
      const [, first, second] = git("rev-list", "--parents", "-n", "1", "HEAD").split(" ");
      return second ? first : git("merge-base", "HEAD", `origin/${process.env.GITHUB_BASE_REF}`);
    }
    if (process.env.GITHUB_EVENT_NAME === "push") {
      return (JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH!, "utf8")) as { before: string }).before;
    }
    return git("merge-base", "HEAD", "origin/main");
  } catch {
    return undefined;
  }
}

function scanAt(commit: string) {
  const dir = mkdtempSync(join(tmpdir(), "pier-style-base-"));
  try {
    git("archive", "--output", join(dir, "base.tar"), commit, "packages/web/src");
    execFileSync("tar", ["-xf", join(dir, "base.tar"), "-C", dir]);
    return scan(join(dir, "packages/web/src"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function movedSince(commit: string) {
  const moved = new Map<string, string>();
  for (const row of git("diff", "--name-status", "-M", commit, "--", "packages/web/src").split("\n")) {
    const [status, from, to] = row.split("\t");
    if (status?.startsWith("R") && from && to) moved.set(to.slice("packages/web/src/".length), from.slice("packages/web/src/".length));
  }
  return moved;
}

it("finds font sizes, line heights and spacing off the scales in classes, stylesheets and inline styles", () => {
  const page = component("ui/Example.tsx", [
    'const A = "text-xs text-[13px] leading-5 leading-[1.375] gap-1.5 -mt-2 space-x-3 px-[max(1rem,var(--safe-left))] pt-[min(var(--safe-bottom),0.25rem)] w-[13px]";',
    'const B = "text-[12.5px] leading-[17px] p-7 sm:pl-[3px] space-y-[5px]";',
    "<div style={{ fontSize: 13, lineHeight: 1.5, padding: 7, margin: `${depth}px` }} />;",
  ].join("\n"), shared());
  expect(keys(page, "scale")).toEqual(["text-[12.5px]", "leading-[17px]", "p-7", "sm:pl-[3px]", "space-y-[5px]", "padding: 7", "margin: `${depth}px`"]);
  expect(page.filter((f) => f.rule === "scale").map((f) => f.line)).toEqual([2, 2, 2, 2, 2, 3, 3]);

  const css = stylesheet("ui/example.css", [
    ".page { font-size: .75rem; line-height: 1.25rem; padding: 0 var(--safe-left) 2px; margin: -1rem auto; }",
    ".page { gap: 3px; @apply text-[11.5px] leading-4; font: 500 13px/19px var(--font-sans) !important; }",
    "@page { margin: 18mm }",
  ].join("\n"), shared());
  expect(keys(css, "scale")).toEqual([
    ".page { gap: 3px }", ".page { font: 500 13px/19px var(--font-sans) !important }", "@page { margin: 18mm }", "text-[11.5px]",
  ]);
});

it("finds a page giving a shared control a look of its own", () => {
  const page = component("ui/Example.tsx", [
    'import { FIELD, OUTLINE_BUTTON, PRESSED_BUTTON, PRIMARY_BUTTON, QUIET_BUTTON, segmentClass } from "./bits.tsx";',
    "const INPUT = `${FIELD} w-full`;",
    "<>",
    "  <button className={`${OUTLINE_BUTTON} w-full px-2.5 py-1 text-xs`} />",
    '  <button className={on ? PRESSED_BUTTON : "text-ink-500"} />',
    "  <button className={`${on ? PRESSED_BUTTON : OUTLINE_BUTTON} py-0.5 board-hook`} />",
    "  <button className={`${QUIET_BUTTON} text-ink-400`} />",
    "  <input className={`${INPUT} font-mono focus:ring-red-600`} />",
    '  <button className={PRIMARY_BUTTON} style={{ background: "var(--color-ink-50)", width: 20 }} />',
    '  <Select className="w-40 text-xs" label="Sort" value={1} options={[]} onChange={() => {}} />',
    '  <div className="[&>button]:bg-ink-50 [&_span]:text-xs" />',
    // The fixed classes of segmentClass are on either way; those of the selected state are not.
    "  <button className={`${segmentClass(on)} rounded-md px-1.5 sm:px-2.5`} />",
    "  <button className={`${segmentClass(false)} bg-white ring-1`} />",
    // BackLink and MoreMenu put the page's classes on ICON_BUTTON.
    '  <BackLink className="lg:hidden" />',
    '  <BackLink className="bg-ink-900" />',
    '  <MoreMenu triggerClassName="size-6 text-ink-900" actions={[]} />',
    "</>;",
  ].join("\n"), shared());
  expect(controls(page)).toEqual([
    "6 PRESSED_BUTTON/OUTLINE_BUTTON + py-0.5",
    "7 QUIET_BUTTON + text-ink-400",
    "8 FIELD + font-mono",
    "8 FIELD + focus:ring-red-600",
    "9 PRIMARY_BUTTON + style background: \"var(--color-ink-50)\"",
    "10 Select + text-xs",
    "11 [&>button]:bg-ink-50",
    "13 segmentClass + bg-white",
    "13 segmentClass + ring-1",
    "15 BackLink + bg-ink-900",
    "16 MoreMenu + text-ink-900",
  ]);
});

it("finds stylesheets that style a control itself, by tag, role, state or a class put on a shared control", () => {
  const ctx = shared();
  component("ui/Example.tsx", "<button className={`${PRIMARY_BUTTON} board-create`} />;", ctx);
  const css = stylesheet("ui/example.css", [
    ".page button span, .page :has(> button) { color: red; }",
    ".page { [role=button] { background: none; } .board-create:hover { box-shadow: none; } }",
    ".page input { width: 100%; }",
    ".page button { @apply text-ink-700 w-full; padding: 32px; color: var(--color-red-600) !important; }",
  ].join("\n"), ctx);
  expect(keys(css, "control")).toEqual([
    ".page [role=button] { background: none }", ".page .board-create:hover { box-shadow: none }",
    ".page button { padding: 32px }", ".page button { color: var(--color-red-600) !important }", ".page button { @apply text-ink-700 }",
  ]);
  expect(keys(stylesheet("pixel/theme.css", "html[data-theme] button { color: var(--x); }", ctx), "control")).toEqual([]);
});

const quietButton = (classes: string) =>
  new Map([["ui/Example.tsx", component("ui/Example.tsx", `<button className={\`\${QUIET_BUTTON} ${classes}\`} />;`, shared())]]);

const withCompactButton = (path: string) =>
  readFileSync(join(root, path), "utf8") + (path === "ui/bits.tsx" ? '\nexport const COMPACT_BUTTON = "px-2 py-0.5 text-xs";\n' : "");

it("finds the presets by their names, including one added later", () => {
  const names = [...shared().presets.keys()];
  expect(names).toEqual(expect.arrayContaining(["PRIMARY_BUTTON", "ICON_BUTTON_SM", "FIELD", "FILTER_SELECT", "MENU_ITEM", "segmentClass"]));
  expect(names).not.toEqual(expect.arrayContaining(["FIELD_LABEL"]));
  const page = "<button className={`${COMPACT_BUTTON} py-0.5 bg-ink-50`} />;";
  expect(controls(component("ui/Example.tsx", page, controlContext(withCompactButton)))).toEqual(["1 COMPACT_BUTTON + bg-ink-50"]);
});

it("counts each class added to a preset, so that taking one out is a removal", () => {
  expect(addedSince(quietButton("px-1.5 py-0.5"), quietButton("py-0.5"), new Map())).toEqual([]);
  expect(addedSince(quietButton("px-1.5 py-0.5"), quietButton("py-0.5 text-ink-400"), new Map())).toEqual(["ui/Example.tsx:1 control QUIET_BUTTON + text-ink-400"]);
});

it("replays the two pages that went out unlike the rest on 2026-12-18", () => {
  // PR #556 (6ec7451, ui/boardDesktop.css:63) recolored the Board's filter buttons.
  const filters = stylesheet("ui/boardDesktop.css", ".board-desktop > header {\n  #board-filters {\n    button { color: var(--board-muted); }\n  }\n}", shared());
  expect(filters).toEqual([{ rule: "control", line: 3, key: ".board-desktop > header #board-filters button { color: var(--board-muted) }" }]);
  // PR #565 (29d7e224, ui/boardViews.css:152) gave the overview's actions 12.5px text.
  const overview = stylesheet("ui/boardViews.css", ".overview-line {\n  .overview-action { font-size: .78125rem; line-height: 1.125rem; }\n}", shared());
  expect(overview).toEqual([{ rule: "scale", line: 2, key: ".overview-line .overview-action { font-size: .78125rem }" }]);
});

it("keeps type and spacing on the scales and the shared controls' look in their own files", () => {
  const found = scan(root);
  expect.soft(problems(found, "scale", OFF_SCALE), "Take a size, line height or spacing from the scales in tests/styleScale.ts (packages/web/AGENTS.md, Look). Remove obsolete exceptions.")
    .toEqual([]);
  expect.soft(problems(found, "control", CONTROL_OVERRIDES), "Use a preset of ui/bits.tsx or ui/kit.tsx as it is, or add one there (packages/web/AGENTS.md, Look). Remove obsolete exceptions.")
    .toEqual([]);
});

const base = targetBranch();

it.runIf(process.env.GITHUB_ACTIONS)("finds the target branch to compare with in CI", () => {
  expect(base, "Fetch the target branch's history (actions/checkout with fetch-depth: 0).").toBeDefined();
});

it.runIf(base)("adds no exception the target branch does not have, in that file and as often", { timeout: 60_000 }, () => {
  expect(addedSince(scanAt(base!), scan(root), movedSince(base!)), `New since ${base}: take a step of the scales and a preset as it is (packages/web/AGENTS.md, Look).`)
    .toEqual([]);
});

it("reports new uses with their lines, and exceptions that are no longer needed", () => {
  const found = new Map([["ui/a.css", [{ rule: "scale", line: 4, key: "x" }, { rule: "scale", line: 9, key: "x" }, { rule: "scale", line: 12, key: "y" }] as Finding[]]]);
  expect(problems(found, "scale", { "ui/a.css": ["x", "z"], "ui/gone.css": ["x"] })).toEqual([
    "ui/a.css:4,9 x (2 here, 1 registered)",
    "ui/a.css:12 y",
    'ui/a.css: remove 1 of the exceptions "z"',
    "ui/gone.css: remove the exceptions of a deleted file",
  ]);
});

const at = (line: number, key: string, rule: Finding["rule"] = "scale"): Finding => ({ rule, line, key });

it("compares with the target branch by file, rule, value and count, and allows removals and moves", () => {
  const before = new Map([
    ["ui/a.css", [at(3, ".a { font-size: 13px }"), at(8, ".b { color: red }", "control")]],
    ["ui/old.css", [at(1, ".o { gap: 3px }")]],
    ["ui/gone.css", [at(1, ".g { gap: 5px }")]],
  ]);
  const after = new Map([
    // An exception added to the list along with the value still counts as new.
    ["ui/a.css", [at(3, ".a { font-size: 13px }"), at(5, ".a { font-size: 13px }"), at(8, ".b { color: blue }", "control"), at(9, ".another-page { font-size: 12.5px }")]],
    ["ui/new.css", [at(1, ".o { gap: 3px }")]],
    ["ui/other.css", [at(2, ".o { gap: 3px }")]],
  ]);
  expect(addedSince(before, after, new Map([["ui/new.css", "ui/old.css"]]))).toEqual([
    "ui/a.css:3,5 scale .a { font-size: 13px } (2 here, 1 on the target branch)",
    "ui/a.css:8 control .b { color: blue }",
    "ui/a.css:9 scale .another-page { font-size: 12.5px }",
    "ui/other.css:2 scale .o { gap: 3px }",
  ]);
});
