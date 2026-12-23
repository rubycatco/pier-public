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
