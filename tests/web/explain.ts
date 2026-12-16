// A WebKit wait that, when it times out, says what the page showed instead of only what it waited for (T-927):
// a rare CI timeout then carries its own cause (an address the app moved away from, a page that failed to load,
// an error) rather than needing a rerun to guess at it.

import type { Page } from "playwright";

const MAX_EVENTS = 40;

/** Read inside the page: where it is, its headings, alerts, and the start of what it shows. */
const PAGE_STATE = `(() => ({
  url: location.href,
  headings: [...document.querySelectorAll("h1")].map((h) => h.textContent + (h.offsetParent === null ? " (hidden)" : "")),
  alerts: [...document.querySelectorAll('[role="alert"]')].map((a) => a.textContent),
  text: document.body.innerText.slice(0, 600),
}))()`;

/** Starts recording the page's navigations, errors and failed or refused requests; call it before the page loads. */
export function explainPage(page: Page) {
  const started = Date.now();
  const events: string[] = [];
  const note = (line: string): void => {
    events.push(`+${Date.now() - started}ms ${line}`);
    if (events.length > MAX_EVENTS) events.shift();
  };
  page.on("framenavigated", (frame) => {
    if (frame === page.mainFrame()) note(`at ${frame.url()}`);
  });
  page.on("pageerror", (error) => note(`page error: ${error.message}`));
  page.on("console", (message) => {
    if (message.type() === "error") note(`console error: ${message.text()}`);
  });
  page.on("requestfailed", (request) => note(`request failed: ${request.url()} ${request.failure()?.errorText ?? ""}`));
  page.on("response", (response) => {
    if (response.status() >= 400) note(`${response.status()} from ${response.url()}`);
  });

  return {
    /** `page.waitForSelector`, whose timeout error also lists what the page did and showed. */
    async waitFor(selector: string, options?: { timeout?: number }): Promise<void> {
      try {
        await page.waitForSelector(selector, options);
      } catch (error) {
        const state: unknown = await page.evaluate(PAGE_STATE).catch((reason: unknown) => String(reason));
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`${message}\n\nWhat the page did and showed instead:\n${JSON.stringify({ events, state }, null, 1)}`, {
          cause: error,
        });
      }
    },
  };
}
