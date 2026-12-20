import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

it("catches the button copied between References and ConversationUsage even though every class is on scale", () => {
  const classes = "inline-flex shrink-0 items-center gap-1 rounded-md border border-ink-200 bg-white px-1.5 py-0.5 text-xs font-medium text-ink-600 tabular-nums transition-colors pointer-coarse:min-h-8 hover:border-ink-300 hover:bg-ink-100 dark:border-ink-700 dark:bg-ink-800 dark:text-ink-300 dark:hover:border-ink-500";
  const page = component("ui/Example.tsx", [
    'const button = <button type="button" aria-haspopup="dialog"',
    '  className={`' + classes + ' ${className}`} />;',
  ].join("\n"), shared());
  expect(keys(page, "scale")).toEqual([]);
  expect(keys(page, "control")).toEqual([]);
  expect(addedSince(new Map(), new Map([["ui/Example.tsx", page]]), new Map())).toEqual([
    expect.stringMatching(/^ui\/Example\.tsx:2 kit <button> .*bg-white.*hover:bg-ink-100.*px-1\.5/),
  ]);
});

it("follows the styles of a native control through local constants, choices and inline styles", () => {
  const page = component("ui/Example.tsx", [
    'const LOCAL_BUTTON = "rounded-md bg-white";',
    'const box = { borderColor: "var(--color-ink-200)", width: 80 };',
    'function Save() { const look = LOCAL_BUTTON; return <button className={look} />; }',
    'function Retry() { const look = "mx-2"; return <button className={look} />; }',
    '<>',
    '  <input type="search" className="w-full rounded-lg border px-2 text-base" />',
    '  <textarea style={{ padding: 8, marginTop: 4 }} />',
    '  <select style={box} />',
    '  <button className={active ? PRESSED_BUTTON : "bg-white"} />',
    '  <button className={["rounded", active && "bg-ink-100"].join(" ")} />',
    '  <div role="button" className="px-2" />',
    '  <input className={["w-full", enabled && "bg-white"].filter(Boolean).join(" ")} />',
    '  <button className={cn("mx-1", danger && "bg-red-600")} />',
    '  <input style={active ? { ...box, marginTop: 4 } as const : undefined} />',
    '</>;',
  ].join("\n"), shared());
  expect(page.map((f) => `${f.line} ${f.rule} ${f.key}`)).toEqual([
    "3 kit <button> bg-white rounded-md",
    "6 kit <input> border px-2 rounded-lg text-base",
    "7 kit <textarea> style padding: 8",
    '8 kit <select> style border-color: "var(--color-ink-200)"',
    "9 kit <button> bg-white",
    "10 kit <button> bg-ink-100 rounded",
    "11 kit [role=button] px-2",
    "12 kit <input> bg-white",
    "13 kit <button> bg-red-600",
    '14 kit <input> style border-color: "var(--color-ink-200)"',
  ]);
});

it("allows native semantics, page layout and shared extensions, and still protects the new preset", () => {
  const extension = 'export const V2_BUTTON = "rounded-md bg-white px-2";\nexport const BUTTON_LABEL = "block";';
  const ctx = controlContext((path) => readFileSync(join(root, path), "utf8") + (path === "ui/bits.tsx" ? "\n" + extension : ""));
  expect(ctx.presets.has("BUTTON_LABEL")).toBe(false);
  expect(component("ui/bits.tsx", extension + '\nexport const Demo = () => <button className="bg-white px-2" />;', ctx)).toEqual([]);
  expect(component("ui/Example.tsx", [
    'import { V2_BUTTON, FIELD } from "./bits.tsx";',
    'const input = `${FIELD} w-full`;',
    '<>',
    '  <button type="submit" className={`${V2_BUTTON} ml-auto w-full`} />',
    '  <input className={input} style={{ width: 200 }} />',
    '  <button className={segmentClass(active)} aria-pressed={active} />',
    '  <button type="button" className="absolute right-0 shrink-0 sm:hidden" />',
    '  <label className="flex gap-2 text-sm"><input type="checkbox" className="mt-1" /> All</label>',
    '  <input type="file" hidden />',
    '  <textarea />',
    '  <a href="#docs" className="text-ink-900 underline">Docs</a>',
    '</>;',
  ].join("\n"), ctx)).toEqual([]);
  expect(controls(component("ui/Example.tsx", '<button className={`${V2_BUTTON} bg-ink-50`} />;', ctx))).toEqual(["1 V2_BUTTON + bg-ink-50"]);
});

it("checks both new CSS for a control and another use of existing CSS, leaving layout and unrelated elements alone", () => {
  const dir = mkdtempSync(join(tmpdir(), "pier-kit-"));
  try {
    const ui = join(dir, "ui");
    mkdirSync(ui);
    for (const name of ["bits.tsx", "kit.tsx"]) writeFileSync(join(ui, name), "");
    writeFileSync(join(ui, "Page.tsx"), '<button className="save-action selected truncate" />;');
    writeFileSync(join(ui, "page.css"), [
      ".save-action { margin: 4px; width: 100%; }",
      ".save-action:hover { color: var(--color-ink-500); }",
      ".save-action { @apply border w-full; }",
      ".save-action span, .row.selected, li.selected, .card > .truncate { font-weight: 500; }",
    ].join("\n"));
    const before = scan(dir);
    expect(before.get("ui/page.css")).toEqual([
      { rule: "kit", line: 2, key: ".save-action:hover { color: var(--color-ink-500) }" },
      { rule: "kit", line: 3, key: ".save-action { @apply border }" },
    ]);
    writeFileSync(join(ui, "More.tsx"), '<button className="save-action" />;');
    expect(addedSince(before, scan(dir), new Map())).toEqual(["ui/More.tsx:1 kit <button> .save-action"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function scanButtons(...classes: string[]) {
  const path = "ui/Example.tsx";
  const page = ["<>", ...classes.map((c) => `<button className="${c}" />`), "</>;"].join("\n");
  return new Map([[path, component(path, page, shared())]]);
}

it("rejects an extra or restyled copy, even in a file that already has that kind of button", () => {
  const before = scanButtons("bg-white px-2");
  expect(addedSince(before, scanButtons("ml-auto px-2 bg-white"), new Map())).toEqual([]);
  expect(addedSince(before, scanButtons("bg-white px-2", "bg-white px-2"), new Map())).toEqual([
    "ui/Example.tsx:2,3 kit <button> bg-white px-2 (2 here, 1 on the target branch)",
  ]);
  expect(addedSince(before, scanButtons("bg-ink-50 px-2"), new Map())).toEqual(["ui/Example.tsx:2 kit <button> bg-ink-50 px-2"]);
  expect(addedSince(before, scanButtons(), new Map())).toEqual([]);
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

it.runIf(base)("adds no off-scale values, overrides or page-styled controls beyond the target branch", { timeout: 60_000 }, () => {
  expect(addedSince(scanAt(base!), scan(root), movedSince(base!)),
    `New since ${base}. Use PRIMARY_BUTTON, QUIET_BUTTON or FIELD from ui/bits.tsx, Select from ui/kit.tsx, or extend the kit. See packages/web/UI_KIT.md and tests/styleScale.ts.`)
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
