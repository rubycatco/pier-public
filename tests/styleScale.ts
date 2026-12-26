import { readFileSync } from "node:fs";
import { list, parse } from "postcss";
import { __unstable__loadDesignSystem } from "tailwindcss";

/**
 * The web page's type and spacing scales, in CSS pixels (T-1149). They collect the values most of the page already
 * uses: font sizes in at least five files, line heights from Tailwind's leading names and an even-pixel grid, and
 * spacing on the same even grid with 1px for hairlines. Size 0 is for text that is copied and read out but not drawn,
 * such as `dm:` in a reference. To add a step, see packages/web/AGENTS.md (Look).
 */
export const FONT_SIZES = ["0px", "10px", "11px", "12px", "13px", "14px", "15px", "16px", "17px", "18px", "20px", "22px", "24px", "40px", "56px", "96px"] as const;
export const LINE_HEIGHTS = ["1", "1.25", "1.35", "1.375", "1.5", "1.625", "16px", "18px", "20px", "24px"] as const;
export const SPACING = ["0px", "1px", "2px", "4px", "6px", "8px", "10px", "12px", "14px", "16px", "20px", "24px", "32px"] as const;

const sizes = new Set<string>(FONT_SIZES);
const heights = new Set<string>(LINE_HEIGHTS);
const spacing = new Set<string>(SPACING);

// Read the same theme as the web build, including Tailwind's names for sizes and leading.
const theme = parse(readFileSync(new URL(import.meta.resolve("tailwindcss/theme.css")), "utf8"));
for (const path of ["design/src/tokens.css", "web/src/index.css"]) {
  parse(readFileSync(new URL(`../packages/${path}`, import.meta.url), "utf8")).walkAtRules("theme", (rule) => { theme.append(rule.clone()); });
}
const design = await __unstable__loadDesignSystem(theme.toString());
const variables = new Map<string, string>();
theme.walkDecls((decl) => { variables.set(decl.prop, decl.value); });

function onScale(value: string, allowed: ReadonlySet<string>) {
  const token = /^var\((--[\w-]+)\)$/.exec(value);
  if (token) value = variables.get(token[1]!) ?? value;
  // Tailwind generates this multiplication for numeric utilities, including negative margins.
  const multiple = /^calc\(var\(--spacing\) \* (-?[\d.]+)\)$/.exec(value);
  if (multiple) value = `${Number(multiple[1]) * parseFloat(variables.get("--spacing")!)}rem`;
  const length = /^(-?[\d.]+)(px|rem)?$/.exec(value);
  if (!length) return false;
  const n = Number(length[1]);
  if (length[2] === undefined && n !== 0) return allowed.has(String(n));
  const px = length[2] === "rem" ? n * 16 : n;
  return allowed.has(`${allowed === spacing ? Math.abs(px) : px}px`);
}

function validSpace(value: string) {
  // Phone insets come from the device. The fixed part of the padding still has to be on the scale.
  const safe = value.replace(/var\(--safe-(top|bottom|left|right)\)/g, "safe");
  const inset = /^(?:(?:max|min)\(([^,]+),\s*safe\)|(?:max|min)\(safe,\s*([^,]+)\)|calc\((\S+) \+ safe\))$/.exec(safe);
  return safe === "safe" || value === "auto" || onScale(inset?.[1] ?? inset?.[2] ?? inset?.[3] ?? value, spacing);
}

/** Properties whose values must be on a scale. */
export const metric = /^(?:font(?:-size)?|line-height|(?:padding|margin)(?:-[a-z-]+)?|(?:grid-)?(?:(?:column|row)-)?gap)$/;
const appearance = /^(?:all|appearance|color|background|border|box-shadow|outline|ring|opacity|filter|fill|stroke|font|line-height|letter-spacing|text-(?:decoration|shadow|transform)|padding|(?:column-|row-)?gap)(?:-|$)/;
/** Tailwind sets some looks only through its variables, such as `focus:ring-red-600` through `--tw-ring-color`. */
const paintVariable = /^--tw-(?:ring|inset-ring|shadow|inset-shadow|drop-shadow|gradient|outline|border|blur|brightness|contrast|grayscale|hue-rotate|invert|saturate|sepia|backdrop)(?:-|$)/;

/** Whether a property changes how a control looks, as opposed to where it sits or how wide it is. */
export function paints(prop: string) {
  return appearance.test(prop) || paintVariable.test(prop);
}

export function outsideScale(prop: string, value: string): boolean {
  if (!metric.test(prop) || /^(?:inherit|unset|revert|revert-layer)$/.test(value)) return false;
  if (prop === "font-size") return !onScale(value, sizes);
  if (prop === "line-height") {
    // A named text utility includes its own default leading. Explicit slash modifiers are checked below.
    if (/^var\(--tw-leading, var\(--text-\w+--line-height\)\)$/.test(value)) return false;
    return !onScale(value, heights);
  }
  if (prop === "font") {
    const parts = list.space(value.replace(/\s*\/\s*/g, "/"));
    const size = parts.find((part) => /^(?:[\d.]+[a-z%]|var\(--text-|(?:calc|clamp|min|max)\()/.test(part));
    if (!size) return true;
    const [font, leading] = size.split("/");
    return !onScale(font!, sizes) || (leading !== undefined && !onScale(leading, heights));
  }
  return list.space(value).some((part) => !validSpace(part));
}

const cache = new Map<string, { css: boolean; offScale: boolean; paints: boolean }>();

/** Use Tailwind itself to tell a class from other words, text colors from sizes, and to expand arbitrary properties and variants. */
export function utility(word: string) {
  const cached = cache.get(word);
  if (cached) return cached;
  // space-x/y uses the same scale as gap-x/y, but generates a pair of margins with a reversal switch.
  const [css] = design.candidatesToCss([word.replace(/(^|:)space-([xy])-/, "$1gap-$2-")]);
  const result = { css: Boolean(css), offScale: false, paints: false };
  if (css) parse(css).walkDecls(({ prop, value }) => {
    result.offScale ||= outsideScale(prop, value);
    result.paints ||= paints(prop);
  });
  cache.set(word, result);
  return result;
}
