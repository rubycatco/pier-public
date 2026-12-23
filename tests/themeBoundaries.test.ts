import { globSync, readFileSync } from "node:fs";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { expect, it } from "vitest";

const root = fileURLToPath(new URL("../packages/web/src/", import.meta.url));

// Pixel Pier defines its Tailwind tokens in index.css and its dark mode and icon colors in pixel/.
const paletteFiles = new Set(["index.css", "pixel/theme.css"]);
const themeSelectorFiles = new Set(["pixel/theme.css"]);

// These documents render outside the page and cannot inherit its CSS variables.
const standaloneDocuments = new Set(["messages/diagram.ts", "pwa/beaconFavicon.ts"]);

// Keep each exception local to its file and count repeated uses. Delete it when the use goes away.
const existing: Record<string, string[]> = {
  // The shared controls still set the pressed button shadow.
  "ui/bits.tsx": ["oklch(21.6%_0.017_255/0.08)"],
  // These shadows separate floating panes, popups and keycaps from the page.
  "sidePane.ts": ["rgb(51_28_48/0.11)", "rgb(51_28_48/0.06)", "rgb(0_0_0/0.42)", "rgb(0_0_0/0.3)"],
  "ui/DocPage.tsx": ["#24102214"],
  "ui/DocSelectionComments.tsx": ["#24102214"],
  "ui/KeyboardShortcuts.tsx": ["oklch(21.6%_0.017_255/0.12)", "rgb(0_0_0/0.45)"],
  "ui/kit.tsx": ["oklch(21.6%_0.017_255/0.16)", "oklch(21.6%_0.017_255/0.04)", "rgb(0_0_0/0.5)"],
  // The authenticator QR code stays black on white in both modes.
  "ui/TwoFactorSettings.tsx": ["#000"],
};

const themeSelector = /\[\s*data-theme\s*(?:[~|^$*]?=[^\]]*)?\]|data-\[\s*theme\s*=[^\]]*\]/gi;
const literalColor = /#(?:[\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})(?![\w-])|(?<![a-z\d-])(?:rgba?|hsla?|hwb|(?:ok)?l(?:ab|ch)|color)\(\s*(?=[\d.+-]|srgb|display-p3)[^)]*\)/gi;

function localStyles(path: string, source: string): string[] {
  const css = path.endsWith(".css");
  const text = css ? source.replace(/\/\*[\s\S]*?\*\//g, "") : source.replace(/^\s*(?:\/\/.*|\/\*[\s\S]*?\*\/)/gm, "");
  const selectors = themeSelectorFiles.has(path) ? [] : text.match(themeSelector) ?? [];
  if (paletteFiles.has(path) || standaloneDocuments.has(path)) return selectors;

  // Scan CSS declaration values so an ID selector or a reference to an SVG mask is not a color.
  // In scripts, include Tailwind arbitrary values, inline styles and SVG fills, but leave PR numbers in prose alone.
  const values = css
    ? (text.match(/(?:@apply\b|:)[^;{}]+(?=[;}])/g) ?? []).join("\n").replace(/url\([^)]*\)/gi, "")
    : text.replace(/\bPR #\d+\b/gi, "");
  return [...selectors, ...(values.match(literalColor) ?? [])];
}

it("recognizes a page palette even inside a nested rule or light-dark()", () => {
  expect(localStyles("ui/example.css", '.page { [data-theme="pixel-pier"] & { --fill: light-dark(#fff, #13161b); } }'))
    .toEqual(['[data-theme="pixel-pier"]', "#fff", "#13161b"]);
  expect(localStyles("ui/example.css", "html[ data-theme = 'pixel-pier' ] { color: #ABCD; background: rgb(1 2 3); }"))
    .toEqual(["[ data-theme = 'pixel-pier' ]", "#ABCD", "rgb(1 2 3)"]);
  expect(localStyles("ui/example.css", ".page { @apply bg-[#123] dark:text-[#abc]; }")).toEqual(["#123", "#abc"]);
});

it("checks inline styles and Tailwind classes in scripts and components", () => {
  expect(localStyles("ui/Example.tsx", '<div className="data-[theme=pixel-pier]:bg-[#12345678]" style={{ color: "#123" }} />'))
    .toEqual(["data-[theme=pixel-pier]", "#12345678", "#123"]);
  expect(localStyles("example.ts", 'const label = "text-[oklch(80%_0.1_90)]";')).toEqual(["oklch(80%_0.1_90)"]);
});

it("allows theme variables, references and prose", () => {
  expect(localStyles("pixel/theme.css", 'html[data-theme="pixel-pier"] { --color-ink-500: #4e667c; }')).toEqual([]);
  expect(localStyles("index.css", "@theme { --color-ink-500: #4e667c; }")).toEqual([]);
  expect(localStyles("ui/example.css", "#abc { color: var(--color-ink-900); mask: url(#def); }")).toEqual([]);
  expect(localStyles("example.ts", "// A channel such as #123 can be ambiguous.")).toEqual([]);
  expect(localStyles("ui/Example.tsx", '<span className="bg-ink-50">PR #123</span>')).toEqual([]);
});

it("keeps theme selectors and literal colors out of pages and controls", () => {
  const files = globSync("**/*.{css,ts,tsx,js,jsx}", { cwd: root, exclude: ["**/*.test.*"] });
  const unscanned = new Set(Object.keys(existing));
  for (const file of files) {
    const path = file.split(sep).join("/");
    const matches = localStyles(path, readFileSync(join(root, file), "utf8"));
    unscanned.delete(path);
    expect(matches.toSorted(), path + ": Use the theme variables and shared controls in packages/web/AGENTS.md. Remove obsolete exceptions.")
      .toEqual((existing[path] ?? []).toSorted());
  }
  expect([...unscanned], "Remove the exceptions for deleted files.").toEqual([]);
});

// Red says one thing: this waits on the reader, or mentions them (`text-you`, `bg-you`). What went wrong is amber.
// Removed text is content, and an icon's coral is a tint of its drawing.
const redContent = new Set(["ui/PassageDiffText.tsx", "ui/AgentMemory.tsx", "pixel/theme.css"]);
const redShade = /\b(?:red|rose)-\d{2,3}\b/g;

it("keeps red for what waits on the reader", () => {
  for (const file of globSync("**/*.{css,ts,tsx}", { cwd: root, exclude: ["**/*.test.*"] })) {
    const path = file.split(sep).join("/");
    const shades = readFileSync(join(root, file), "utf8").match(redShade) ?? [];
    if (redContent.has(path)) expect(shades, `${path} no longer uses a red: remove it here.`).not.toEqual([]);
    else expect(shades, `${path}: use ALERT_TEXT or TONE.amber for a failure, and text-you for what waits on the reader.`).toEqual([]);
  }
});
