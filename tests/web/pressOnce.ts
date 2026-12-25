import type { Page } from "playwright";

/** The next request to `url` takes longer than a double click. */
export const answersSlowly = (page: Page, url: string) =>
  page.route(url, async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 700));
    await route.fallback();
  }, { times: 1 });
/**
 * Taps whatever is at a point of the window a frame or two after `when` is true of the page, and after the reader's own
 * `first`: which request, which button, and whether it went through.
 */
export const tapAt = (page: Page, when: string, { x, y }: { readonly x: number; readonly y: number }, first = ""): Promise<{ readonly request: string | null; readonly button: string | null; readonly through: boolean }> =>
  page.evaluate(`new Promise((resolve) => {
    const look = () => {
      if (!(${when})) return requestAnimationFrame(look);
      ${first};
      requestAnimationFrame(() => requestAnimationFrame(tap));
    };
    const tap = () => {
      const target = document.elementFromPoint(${x}, ${y});
      const through = target.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1, clientX: ${x}, clientY: ${y} }));
      resolve({ request: target.closest("[data-request-card]")?.getAttribute("data-request-card") ?? null, button: target.closest("button")?.textContent ?? null, through });
    };
    look();
  })`);
/** Presses `button` with the mouse the moment `when` (a selector) is true of the page; whether the press went through. */
export const pressOnce = (page: Page, when: string, button: string): Promise<unknown> =>
  page.evaluate(`new Promise((resolve) => {
    const press = () => {
      if (!(${when})) return false;
      const target = document.querySelector(${JSON.stringify(button)});
      const box = target.getBoundingClientRect();
      resolve(target.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1, clientX: box.x + 5, clientY: box.y + 5 })));
      return true;
    };
    if (press()) return;
    let pressed = false;
    const look = () => { pressed ||= press(); return pressed; };
    const observer = new MutationObserver(() => { if (look()) observer.disconnect(); });
    observer.observe(document.body, { childList: true, subtree: true });
    // A picture that loads changes nothing in the document, only where things are.
    const frame = () => { if (!look()) requestAnimationFrame(frame); };
    requestAnimationFrame(frame);
  })`);
