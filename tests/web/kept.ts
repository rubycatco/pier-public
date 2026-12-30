// What the browser keeps to open at once (T-2117), for the tests of it.
import { expect } from "vitest";
import type { BrowserContext, Page } from "playwright";

export const PHONE = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, serviceWorkers: "block" } as const;
export const DESK = { viewport: { width: 1280, height: 800 }, serviceWorkers: "block" } as const;
export const refused = { status: 401, json: { error: { code: "UNAUTHENTICATED", message: "Session expired." } } };

interface KeptRecord {
  readonly name: string;
  readonly actorId?: string;
  readonly sessionKey?: string;
}

/** What this browser keeps, or nothing when it has no database of it. Looking makes none. */
export const keptIn = (page: Page): Promise<readonly KeptRecord[] | null> =>
  page.evaluate(`new Promise((resolve, reject) => {
    const opening = indexedDB.open("pier.kept");
    opening.onupgradeneeded = () => opening.transaction.abort();
    opening.onerror = () => resolve(null);
    opening.onsuccess = () => {
      const all = opening.result.transaction("lists").objectStore("lists").getAll();
      all.onsuccess = () => { opening.result.close(); resolve(all.result); };
      all.onerror = () => reject(all.error);
    };
  })`);
export const namesIn = async (page: Page): Promise<readonly string[] | undefined> => (await keptIn(page))?.map(({ name }) => name);

/** The page writes what changed at once when it is put away, and otherwise only after a while. */
export const putAway = (page: Page): Promise<unknown> => page.evaluate(`window.dispatchEvent(new Event("pagehide"))`);
/**
 * Everything kept, as text, with what the page has to write by then; or only the list named. The lists come from the
 * server one by one and are written as they come: before the page is closed, wait for the one that is drawn next.
 */
export const textIn = async (page: Page, list?: string): Promise<string> => {
  await putAway(page);
  const all = await keptIn(page);
  return JSON.stringify(list === undefined ? all : (all?.find(({ name }) => name === list) ?? null));
};

/** Waits until this browser keeps the lists named, and knows how long the sign-in lasts, without which it draws none. */
export const kept = async (page: Page, ...names: readonly (string | RegExp)[]): Promise<void> => {
  const written = async () => (await putAway(page), namesIn(page));
  await expect.poll(written, { timeout: 10_000 }).toEqual(expect.arrayContaining(names.map((name) => (typeof name === "string" ? name : expect.stringMatching(name)))));
  await expect.poll(() => page.evaluate(`localStorage.getItem("pier.sessionActor")`)).toContain("expiresAt");
};
export const A_CHANNEL = /^timeline /;

/** Holds back what the server answers to `url`, from now until the returned function is called. */
export async function hold(where: Page | BrowserContext, url: string): Promise<() => Promise<void>> {
  const held = Promise.withResolvers<void>();
  await where.route(url, async (route) => {
    await held.promise;
    await route.continue().catch(() => undefined);
  });
  return async () => {
    held.resolve();
    await where.unroute(url);
  };
}

/** A message in the open conversation. The conversation list can have the words too, out of sight. */
export const said = (page: Page, text: string) => page.locator("[data-chat-row]").getByText(text).first();

/** Every request to the API from now on, as `GET /api/inbox`. */
export function requestsOf(page: Page): string[] {
  const asked: string[] = [];
  page.on("request", (request) => {
    const { pathname, search } = new URL(request.url());
    if (pathname.startsWith("/api/")) asked.push(`${request.method()} ${pathname}${search}`);
  });
  return asked;
}

/** Reloads after signing in so even a session started through the form has an expiry from /api/me. */
export async function signInAndReload(page: Page, signIn: (page: Page, token?: string) => Promise<void>, token?: string): Promise<void> {
  await signIn(page, token);
  await page.reload();
  await page.locator('main header:visible, nav[aria-label="Conversations"]:visible').first().waitFor();
}

export const loginButton = (page: Page) => page.getByRole("button", { name: /API token/i });
