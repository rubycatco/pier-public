import type { Page } from "playwright";
import { expect } from "vitest";

// The words below 4.5:1 inside `root`. A tab's own box is drawn by a sibling behind its words, so it is read from there.
const TOO_FAINT = `((root) => {
  const context = Object.assign(document.createElement("canvas"), { width: 1, height: 1 }).getContext("2d", { willReadFrequently: true });
  const rgba = (color) => {
    context.clearRect(0, 0, 1, 1);
    context.fillStyle = color;
    context.fillRect(0, 0, 1, 1);
    const [r, g, b, a] = context.getImageData(0, 0, 1, 1).data;
    return [r, g, b, a / 255];
  };
  const over = (top, under) => [0, 1, 2].map((i) => top[i] * top[3] + under[i] * (1 - top[3])).concat(1);
  const light = (color) => [0.2126, 0.7152, 0.0722].reduce((sum, part, i) => {
    const value = color[i] / 255;
    return sum + part * (value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
  }, 0.05);
  const faint = [];
  let words = 0;
  for (const element of root.querySelectorAll("*")) {
    const says = [...element.childNodes].some((node) => node.nodeType === 3 && node.textContent.trim());
    if (!says || !element.checkVisibility({ opacityProperty: true }) || element.closest(".sr-only")) continue;
    const layers = [];
    for (let at = element; at; at = at.parentElement) {
      const tab = at.querySelector(":scope > [data-tab-indicator]");
      for (const part of tab ? [tab, at] : [at]) layers.push(rgba(getComputedStyle(part).backgroundColor));
    }
    const behind = layers.reduceRight((under, layer) => over(layer, under), [255, 255, 255, 1]);
    const [low, high] = [light(over(rgba(getComputedStyle(element).color), behind)), light(behind)].sort((a, b) => a - b);
    words += 1;
    if (high / low < 4.5) faint.push(element.textContent.trim().slice(0, 24) + " " + (high / low).toFixed(2));
  }
  return { words, faint };
})`;

/** At least `atLeast` words under `selector`, none of them faint, in both schemes. */
export async function expectReadable(page: Page, selector: string, atLeast: number): Promise<void> {
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
    // The page follows the device a moment later, and its rows then fade between colors.
    await expect.poll(() => page.locator("html").getAttribute("data-scheme")).toBe(colorScheme);
    await expect.poll(async () => {
      const { words, faint } = (await page.evaluate(`${TOO_FAINT}(document.querySelector('${selector}'))`)) as { words: number; faint: string[] };
      return words < atLeast ? `only ${words} words` : faint;
    }, { message: `${selector}, ${colorScheme}` }).toEqual([]);
  }
}

// The words and icons below 4.5:1 inside `root`, measured on a picture of the page taken without them.
const TOO_FAINT_ON_PICTURE = `(async (root, png) => {
  const picture = await createImageBitmap(new Blob([Uint8Array.from(atob(png), (each) => each.charCodeAt(0))], { type: "image/png" }));
  const context = Object.assign(document.createElement("canvas"), { width: picture.width, height: picture.height }).getContext("2d", { willReadFrequently: true });
  const light = ([r, g, b]) => [r, g, b].reduce((sum, part, i) => {
    const value = part / 255;
    return sum + [0.2126, 0.7152, 0.0722][i] * (value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
  }, 0.05);
  const faint = [];
  const marks = [...root.querySelectorAll("svg, .truncate")];
  for (const mark of marks) {
    context.fillStyle = getComputedStyle(mark).color;
    context.fillRect(0, 0, 1, 1);
    const ink = light(context.getImageData(0, 0, 1, 1).data);
    context.drawImage(picture, 0, 0);
    const { left, top, width, height } = mark.getBoundingClientRect();
    const { data } = context.getImageData(Math.ceil(left), Math.ceil(top), Math.floor(width) - 1, Math.floor(height) - 1);
    const ratios = [];
    for (let i = 0; i < data.length; i += 4) {
      const behind = light(data.subarray(i, i + 3));
      ratios.push(Math.max(ink, behind) / Math.min(ink, behind));
    }
    // A few bright pixels at the edge of the box do not make a word hard to read.
    const least = ratios.sort((a, b) => a - b)[Math.floor(ratios.length * 0.02)];
    if (least < 4.5) faint.push((mark.textContent.trim() || "icon") + " " + least.toFixed(2));
  }
  return { marks: marks.length, faint };
})`;

const PICTURES_LOADED = `((root) => Promise.all([root, ...root.querySelectorAll("*")].flatMap((each) =>
  [...getComputedStyle(each).backgroundImage.matchAll(/url\\("([^"]+)"\\)/g)].map(([, src]) => Object.assign(new Image(), { src }).decode()),
)).then((all) => all.length))`;

/** As `expectReadable`, for words and icons that stand on a picture, at the page's present size and in both schemes. */
export async function expectReadableOnPicture(page: Page, selector: string, atLeast: number): Promise<void> {
  const hide = (value: string) => page.evaluate(`document.querySelectorAll('${selector} :is(svg, .truncate, .tabular-nums)').forEach((each) => { each.style.visibility = "${value}"; })`);
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
    await expect.poll(() => page.locator("html").getAttribute("data-scheme")).toBe(colorScheme);
    await page.evaluate(`${PICTURES_LOADED}(document.querySelector('${selector}'))`);
    await hide("hidden");
    const png = (await page.screenshot({ scale: "css" })).toString("base64");
    await hide("");
    const { marks, faint } = (await page.evaluate(`${TOO_FAINT_ON_PICTURE}(document.querySelector('${selector}'), "${png}")`)) as { marks: number; faint: string[] };
    expect(marks, `${selector}, ${colorScheme}`).toBeGreaterThanOrEqual(atLeast);
    expect(faint, `${selector}, ${colorScheme}`).toEqual([]);
  }
}
