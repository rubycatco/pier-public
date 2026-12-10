/**
 * Serves the built web page (`packages/web/dist`) from the API's own origin,
 * so the page needs no CORS and no configuration to find the server.
 */

import { serveStatic } from "@hono/node-server/serve-static";
import type { Hono } from "hono";

/**
 * The page keeps its user's token in the browser, so it must not run anyone
 * else's script: everything it loads comes from this origin, and nothing may
 * frame it. Messages are shown as sanitized Markdown; this is the second lock.
 */
const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  // blob: is how attached images are shown: the page fetches them with its token and only it makes such URLs.
  "img-src 'self' data: blob:",
  // data: lets the owner's sandbox="" public-preview iframe resolve in-page #sec-... ToC jumps without hitting frame-ancestors 'none'.
  "frame-src 'self' data:",
  "style-src 'self' 'unsafe-inline'",
  "object-src 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
  "form-action 'none'",
].join("; ");

/** A path the page's own router handles: no file extension, and not the API's, git's, public preview's or a probe's. */
const isPagePath = (path: string): boolean => !/^\/(api|git|healthz|readyz|p)(\/|$)/.test(path) && path !== "/robots.txt" && !/\.[a-z0-9]+$/i.test(path);

export function serveWebPage<E extends object>(app: Hono<E>, webRoot: string): void {
  app.use("*", async (c, next) => {
    await next();
    if (/^\/(api|p)(\/|$)/.test(c.req.path) || c.req.path === "/robots.txt") return;
    c.header("Content-Security-Policy", CONTENT_SECURITY_POLICY);
    c.header("X-Content-Type-Options", "nosniff");
    c.header("Referrer-Policy", "no-referrer");
    // Files under /assets carry a hash of their content in their name; everything else may change with the next build.
    if (c.res.status === 200) {
      c.header("Cache-Control", c.req.path.startsWith("/assets/") ? "public, max-age=31536000, immutable" : "no-cache");
    }
  });

  app.get("*", serveStatic({ root: webRoot }));
  // Any other page path is the page itself, which decides what to show for it.
  const page = serveStatic({ root: webRoot, path: "index.html" });
  app.get("*", (c, next) => (isPagePath(c.req.path) ? page(c, next) : next()));
}
