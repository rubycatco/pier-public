/**
 * How an `html` block's frame looks before the writer's own styles (T-1268): in Pixel Pier, as the page around it is,
 * so a mockup that names no color of its own sits in the page in light and in dark alike, and one that does can take
 * Pier's colors by name instead of guessing them.
 *
 * The frame is a document of its own and inherits nothing from the page, nor may it load the page's style sheet, so
 * the page's own values are read where it shows (`frameTheme`) and written into the frame's head (`frameStyle`):
 *
 * - Pixel Pier's tokens under the page's names (`--color-ink-50` … `--color-signal-950`, `--color-brand`,
 *   `--font-sans` …), as the page has them in the reader's scheme. Like the page's, the ink scale does not turn
 *   over in dark: text that is dark in light needs another step in dark.
 * - Roles that do turn over (`--pier-text`, `--pier-border` …): the steps the page itself takes for prose,
 *   hairlines and panels in each scheme. What a writer reaches for first.
 * - Quiet defaults for prose, tables, code and plain controls, all inside `:where()`: any rule of the writer's,
 *   whatever its order, wins over them.
 *
 * The frame is drawn again when the reader's scheme changes, so these follow it.
 */

/** The page's tokens a frame is given: the ones Pixel Pier always declares (`@theme static` in `tokens.css` of packages/design). */
export const FRAME_TOKENS: readonly string[] = [
  ...["ink", "signal"].flatMap((scale) => [50, 100, 200, 300, 400, 500, 600, 700, 800, 900, 950].map((step) => `--color-${scale}-${step}`)),
  "--color-brand",
  "--color-working",
  "--color-beacon",
  "--font-sans",
  "--font-mono",
];

/** Each role's value in light and in dark, from the page's own pairs (`.html-block-frame`, `.markdown`, `@pier/design/bits`). */
export const FRAME_ROLES: Readonly<Record<string, readonly [light: string, dark: string]>> = {
  /** The frame's own ground, as its outline in the page draws it. */
  "--pier-bg": ["white", "var(--color-ink-950)"],
  /** A panel, a card or a table's head, set apart from the ground. */
  "--pier-surface": ["var(--color-ink-50)", "var(--color-ink-900)"],
  "--pier-text": ["var(--color-ink-900)", "var(--color-ink-100)"],
  "--pier-muted": ["var(--color-ink-500)", "var(--color-ink-400)"],
  "--pier-border": ["var(--color-ink-200)", "var(--color-ink-700)"],
  "--pier-accent": ["var(--color-signal-600)", "var(--color-signal-400)"],
  /** A chosen row or option. */
  "--pier-accent-soft": ["var(--color-signal-50)", "var(--color-signal-950)"],
  /** Text on `--pier-accent`. */
  "--pier-on-accent": ["white", "var(--color-ink-950)"],
  "--pier-alert": ["var(--color-beacon)", "var(--color-beacon)"],
};

/** What a frame is given of the page: its scheme and its tokens' values there. */
export interface FrameTheme {
  readonly dark: boolean;
  readonly tokens: readonly (readonly [name: string, value: string])[];
}

/**
 * The page's tokens as `read` gives them (the page root's computed style), for a reader in `dark` or not. A token the
 * page does not have, or a value that could end the declaration or the frame's `<style>`, is left out.
 */
export function frameTheme(read: (name: string) => string, dark: boolean): FrameTheme {
  const tokens = FRAME_TOKENS.flatMap((name) => {
    const value = read(name).trim();
    return value === "" || /[<>{};\\]/.test(value) ? [] : [[name, value] as const];
  });
  return { dark, tokens };
}

/**
 * Prose, tables, code and plain controls as the page draws them, compact; nothing the writer says is outweighed, nor
 * what their HTML says of itself: a picture keeps the height it is given (`<img height="24">`). A field a reader can
 * type in is 16px in a narrow frame, as `FIELD` is on a phone, or iOS zooms the page in when it takes focus.
 */
const DEFAULTS = `:where(*, *::before, *::after) { box-sizing: border-box; }
:where(body) { margin: 12px; color: var(--pier-text); font: 14px/1.5 var(--font-sans, system-ui, sans-serif); overflow-wrap: anywhere; accent-color: var(--pier-accent); }
:where(h1, h2, h3, h4, h5, h6) { margin: 0 0 8px; font-weight: 650; line-height: 1.35; }
:where(h1) { font-size: 20px; }
:where(h2) { font-size: 18px; }
:where(h3) { font-size: 16px; }
:where(h4, h5, h6) { font-size: 14px; }
:where(p, ul, ol, dl, table, pre, blockquote, figure, details, fieldset) { margin: 0 0 8px; }
:where(body > :last-child) { margin-bottom: 0; }
:where(ul, ol) { padding-left: 20px; }
:where(small, figcaption) { color: var(--pier-muted); font-size: 12px; }
:where(a) { color: inherit; text-decoration: underline var(--color-signal-400); text-underline-offset: 3px; }
:where(hr) { margin: 12px 0; border: 0; border-top: 1px solid var(--pier-border); }
:where(table) { border-collapse: collapse; font-size: 13px; }
:where(th, td) { padding: 4px 8px; border: 1px solid var(--pier-border); text-align: left; vertical-align: top; }
:where(th) { background: var(--pier-surface); font-weight: 650; }
:where(code, kbd, samp, pre) { font-family: var(--font-mono, ui-monospace, monospace); font-size: 12px; }
:where(:not(pre) > code, kbd) { padding: 1px 4px; border-radius: 3px; background: var(--pier-surface); }
:where(pre) { padding: 8px 12px; overflow-x: auto; overflow-wrap: normal; border: 1px solid var(--pier-border); border-radius: 5px; background: var(--pier-surface); }
:where(blockquote) { margin-left: 0; padding-left: 12px; border-left: 2px solid var(--pier-border); color: var(--pier-muted); }
:where(button, input, select, textarea) { color: inherit; font: inherit; }
:where(button) { font-size: 12px; }
:where(input, select, textarea) { font-size: 16px; }
@media (min-width: 640px) { :where(input, select, textarea) { font-size: 14px; } }
:where(button, select, textarea, input:not([type="checkbox"], [type="radio"], [type="range"], [type="color"])) { padding: 2px 10px; border: 1px solid var(--pier-border); border-radius: 5px; background: var(--pier-bg); }
:where(img, video) { max-width: 100%; }
:where(svg:not([fill])) { fill: currentColor; }`;

/** The frame's style before the writer's: the scheme, the page's tokens, the roles in that scheme, and the defaults. */
export function frameStyle({ dark, tokens }: FrameTheme): string {
  const declarations = [
    `color-scheme: ${dark ? "dark" : "light"};`,
    ...tokens.map(([name, value]) => `${name}: ${value};`),
    ...Object.entries(FRAME_ROLES).map(([name, [light, inDark]]) => `${name}: ${dark ? inDark : light};`),
  ];
  return `:root { ${declarations.join(" ")} }\n${DEFAULTS}`;
}
