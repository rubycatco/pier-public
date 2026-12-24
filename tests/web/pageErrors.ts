// Errors a page threw and nobody caught, which fail the test they came up in (T-1604). A test looks at what the page
// shows, and a page that threw may still show it.

import type { Browser, BrowserContext } from "playwright";

/**
 * What WebKit tells as an error and is none of the page's:
 * - a request that failed, was refused by the test or was cut off as the page went. The page's own handling of it
 *   decides: when it has none, the rejection comes as an error of its own.
 * - a ResizeObserver whose callback changed a size again: the browser delivers the rest in the next frame.
 */
const NOT_THROWN = [
  // "Fetch API cannot load http://… due to access control checks.", of which Playwright takes all up to "http" for the error's name.
  / due to access control checks\.$/,
  /^ResizeObserver loop completed with undelivered notifications\.$/,
];

export class PageErrors {
  #thrown: string[] = [];
  #expected: RegExp[] = [];

  constructor(browser: Pick<Browser, "on">) {
    browser.on("context", (context) => this.watch(context));
  }

  /** Listens to a context that is none of the browser's, such as one on disk. */
  watch(context: Pick<BrowserContext, "on">): void {
    context.on("weberror", (thrown) => {
      const error = thrown.error();
      const text = error.message.trim();
      if (NOT_THROWN.some((pattern) => pattern.test(text))) return;
      // A rejection has no stack; where there is one, it begins with the words.
      this.#thrown.push(`${error.stack || `${error.name}: ${text}`}\n  on ${thrown.page()?.url() ?? "a closed page"}`);
    });
  }

  /** The running test makes the page throw errors like this one. */
  expect(pattern: RegExp): void {
    this.#expected.push(pattern);
  }

  /** What the page threw since the last call that no `expect` named, and starts over. */
  take(): string[] {
    const unexpected = this.#thrown.filter((error) => !this.#expected.some((pattern) => pattern.test(error)));
    this.#thrown = [];
    this.#expected = [];
    return unexpected;
  }
}
