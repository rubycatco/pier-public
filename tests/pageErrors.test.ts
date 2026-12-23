import type { Browser } from "playwright";
import { expect, it } from "vitest";

import { PageErrors } from "./web/pageErrors.ts";

/** An error as Playwright gives it: what it says split in two at the first colon. */
const error = (name: string, message: string, stack = "") => Object.assign(new Error(message), { name, stack });

/** A browser whose one page throws what it is given. */
function browserThrowing() {
  const listeners: ((event: unknown) => void)[] = [];
  const context = { on: (_event: string, listener: (event: unknown) => void) => listeners.push(listener) };
  const browser = { on: (_event: string, listener: (given: unknown) => void) => listener(context) } as unknown as Pick<Browser, "on">;
  const errors = new PageErrors(browser);
  const page = { url: () => "http://127.0.0.1:1/#/board" };
  return { errors, throws: (thrown: Error) => listeners.forEach((listen) => listen({ error: () => thrown, page: () => page })) };
}

it("leaves out what WebKit tells of a cut-off request and a late ResizeObserver, and keeps the rest until it is taken (T-1604)", () => {
  const { errors, throws } = browserThrowing();
  // Word for word as in CI: "Fetch API cannot load http://127.0.0.1:1/api/me due to access control checks."
  throws(error("Fetch API cannot load http", "/127.0.0.1:1/api/me due to access control checks.", "Fetch API cannot load http://127.0.0.1:1/api/me due to access control checks.\n    at unknown"));
  throws(error("", "ResizeObserver loop completed with undelivered notifications."));
  expect(errors.take()).toEqual([]);

  throws(error("Unhandled Promise Rejection", "TypeError: Load failed"));
  expect(errors.take()).toEqual(["Unhandled Promise Rejection: TypeError: Load failed\n  on http://127.0.0.1:1/#/board"]);
  expect(errors.take()).toEqual([]);
});

it("leaves out what the running test said to expect, and nothing of that in the next", () => {
  const { errors, throws } = browserThrowing();
  errors.expect(/on purpose/);
  throws(error("Error", "on purpose"));
  throws(error("Error", "by mistake"));
  expect(errors.take()).toEqual([expect.stringContaining("Error: by mistake")]);
  throws(error("Error", "on purpose"));
  expect(errors.take()).toHaveLength(1);
});
