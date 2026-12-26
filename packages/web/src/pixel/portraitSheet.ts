/**
 * The drawings of everyone's portraits, in a stylesheet of their own (T-1744). They were nearly half of the one the page
 * waits for before it draws anything, the sign-in form included. This one is asked for while the server is asked who
 * this is, so nothing waits for it and it is seldom behind the first list of people. The service worker keeps it with
 * the other stylesheets, so views without a connection have their portraits too.
 */
import sheetUrl from "@pier/design/portraits.css?url";

let asked = false;

/** Adds the portraits to the page, once. A load that fails is tried again when the page or the connection is back. */
export function loadPortraits(): void {
  if (asked) return;
  asked = true;
  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.href = sheetUrl;
  link.addEventListener("error", () => {
    link.remove();
    const again = (): void => {
      if (document.visibilityState !== "visible") return;
      document.removeEventListener("visibilitychange", again);
      window.removeEventListener("online", again);
      asked = false;
      loadPortraits();
    };
    document.addEventListener("visibilitychange", again);
    window.addEventListener("online", again);
  });
  document.head.append(link);
}
