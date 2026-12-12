import { describe, expect, it } from "vitest";

import {
  activateShellCache,
  CANONICAL_SHELL_HTML,
  classifyShellRequest,
  installShellCache,
  isKnownPageEntryPath,
  respondToShellFetch,
  shellCacheName,
  type ShellCache,
  type ShellCacheStorage,
} from "./shellCache.ts";

const cacheRequestKey = (request: RequestInfo | URL): string => {
  if (typeof request === "string") return request;
  if (request instanceof URL) return request.pathname;
  return new URL(request.url).pathname;
};

function createMemoryCaches(): ShellCacheStorage & { readonly dump: () => Map<string, Map<string, Response>> } {
  const buckets = new Map<string, Map<string, Response>>();
  return {
    async open(name: string): Promise<ShellCache> {
      let bucket = buckets.get(name);
      if (bucket === undefined) {
        bucket = new Map();
        buckets.set(name, bucket);
      }
      return {
        async match(request) {
          return bucket.get(cacheRequestKey(request))?.clone();
        },
        async put(request, response) {
          bucket.set(cacheRequestKey(request), response.clone());
        },
      };
    },
    async keys() {
      return [...buckets.keys()];
    },
    async delete(name: string) {
      return buckets.delete(name);
    },
    dump: () => buckets,
  };
}

const ORIGIN = "https://pier.example";
const PRECACHED = new Set([
  "/index.html",
  "/manifest.webmanifest",
  "/favicon.svg",
  "/apple-touch-icon.png",
  "/icon-192.png",
  "/assets/index-v1.js",
  "/assets/index-v1.css",
]);

describe("Service Worker static shell routing and cache lifecycle", () => {
  it("bypasses non-GET, cross-origin, /api/*, /ws/*, /auth/*, /git/*, /pair/*, probes, and /sw.js", () => {
    const bypassed: readonly (readonly [string, string, string])[] = [
      ["POST", `${ORIGIN}/`, "cors"],
      ["GET", "https://other.example/assets/index-v1.js", "no-cors"],
      ["GET", `${ORIGIN}/api/version`, "cors"],
      ["GET", `${ORIGIN}/api/version`, "navigate"],
      ["GET", `${ORIGIN}/api/me`, "cors"],
      ["GET", `${ORIGIN}/api/attachments/123/photo.png`, "navigate"],
      ["GET", `${ORIGIN}/ws/web`, "websocket"],
      ["GET", `${ORIGIN}/auth/login`, "cors"],
      ["GET", `${ORIGIN}/git/memory/max.git/info/refs`, "cors"],
      ["GET", `${ORIGIN}/pair/start`, "cors"],
      ["GET", `${ORIGIN}/healthz`, "navigate"],
      ["GET", `${ORIGIN}/readyz`, "cors"],
      ["GET", `${ORIGIN}/sw.js`, "same-origin"],
      ["GET", `${ORIGIN}/missing.png`, "navigate"],
      ["GET", `${ORIGIN}/unknown-route`, "navigate"],
    ];

    for (const [method, requestUrl, mode] of bypassed) {
      expect(
        classifyShellRequest({ method, requestUrl, selfOrigin: ORIGIN, mode, precachedPaths: PRECACHED }),
        `${method} ${requestUrl} (${mode})`,
      ).toEqual({ kind: "bypass" });
    }
  });

  it("limits navigation HTML fallback strictly to known web page entries (/ and /debug)", () => {
    expect(isKnownPageEntryPath("/")).toBe(true);
    expect(isKnownPageEntryPath("/index.html")).toBe(true);
    expect(isKnownPageEntryPath("/debug")).toBe(true);
    expect(isKnownPageEntryPath("/debug/")).toBe(true);
    expect(isKnownPageEntryPath("/api/version")).toBe(false);
    expect(isKnownPageEntryPath("/missing.png")).toBe(false);

    expect(
      classifyShellRequest({
        method: "GET",
        requestUrl: `${ORIGIN}/#/c/dev`,
        selfOrigin: ORIGIN,
        mode: "navigate",
        precachedPaths: PRECACHED,
      }),
    ).toEqual({ kind: "navigate", pathname: "/" });

    expect(
      classifyShellRequest({
        method: "GET",
        requestUrl: `${ORIGIN}/debug?agent=max`,
        selfOrigin: ORIGIN,
        mode: "navigate",
        precachedPaths: PRECACHED,
      }),
    ).toEqual({ kind: "navigate", pathname: "/debug" });
  });

  it("precaches shell assets with reload semantics for unhashed files and retains one prior shell cache on activate", async () => {
    const caches = createMemoryCaches();
    const seenInit = new Map<string, RequestInit | undefined>();
    const fakeFetch: typeof fetch = async (input, init) => {
      const path = typeof input === "string" ? input : input instanceof URL ? input.pathname : new URL(input.url).pathname;
      seenInit.set(path, init);
      return new Response(`body:${path}`, { status: 200 });
    };

    await installShellCache(caches, fakeFetch, "v1", ["/", "/manifest.webmanifest", "/assets/index-v1.js"]);
    expect(seenInit.get("/index.html")?.cache).toBe("reload");
    expect(seenInit.get("/manifest.webmanifest")?.cache).toBe("reload");
    expect(seenInit.get("/assets/index-v1.js")?.cache).toBeUndefined();

    // Unrelated cache must never be deleted.
    await (await caches.open("custom-other-cache")).put("/x", new Response("keep"));
    await installShellCache(caches, fakeFetch, "v2", ["/index.html", "/assets/index-v2.js"]);
    await installShellCache(caches, fakeFetch, "v3", ["/index.html", "/assets/index-v3.js"]);

    const deleted = await activateShellCache(caches, "v3", 1);
    expect(deleted).toEqual([shellCacheName("v1")]);
    expect(await caches.keys()).toEqual(["custom-other-cache", shellCacheName("v2"), shellCacheName("v3")]);
  });

  it("reuses unchanged content-hashed /assets/* from prior shell caches while still reloading unhashed shell files", async () => {
    const caches = createMemoryCaches();
    const fetched: string[] = [];
    const fakeFetch: typeof fetch = async (input) => {
      const path = typeof input === "string" ? input : input instanceof URL ? input.pathname : new URL(input.url).pathname;
      fetched.push(path);
      return new Response(`net:${path}`, { status: 200 });
    };

    await installShellCache(caches, fakeFetch, "v1", [
      "/index.html",
      "/manifest.webmanifest",
      "/assets/vendor-react-same.js",
      "/assets/ibm-plex-sans-latin-wght-normal-same.woff2",
      "/assets/index-v1.js",
    ]);
    fetched.length = 0;

    // Build v2 keeps the same vendor and font hashes and changes only the app entry script.
    await installShellCache(caches, fakeFetch, "v2", [
      "/index.html",
      "/manifest.webmanifest",
      "/assets/vendor-react-same.js",
      "/assets/ibm-plex-sans-latin-wght-normal-same.woff2",
      "/assets/index-v2.js",
    ]);

    expect(fetched.toSorted()).toEqual(["/assets/index-v2.js", "/index.html", "/manifest.webmanifest"]);

    // Even after v1 is purged on a later deploy, v2 retains its own cloned copy of the reused assets.
    await installShellCache(caches, fakeFetch, "v3", [
      "/index.html",
      "/assets/vendor-react-same.js",
      "/assets/index-v3.js",
    ]);
    await activateShellCache(caches, "v3", 1);

    const v2Cache = await caches.open(shellCacheName("v2"));
    expect(await (await v2Cache.match("/assets/vendor-react-same.js"))?.text()).toBe("net:/assets/vendor-react-same.js");
    const v3Cache = await caches.open(shellCacheName("v3"));
    expect(await (await v3Cache.match("/assets/vendor-react-same.js"))?.text()).toBe("net:/assets/vendor-react-same.js");
  });

  it("serves network HTML when online, keeps cached shell atomic, falls back offline, and serves prior lazy chunks", async () => {
    const caches = createMemoryCaches();
    await (await caches.open(shellCacheName("v1"))).put(CANONICAL_SHELL_HTML, new Response("<html>v1</html>"));
    await (await caches.open(shellCacheName("v1"))).put("/assets/DocEditor-old.js", new Response("editor-v1"));
    await (await caches.open(shellCacheName("v2"))).put(CANONICAL_SHELL_HTML, new Response("<html>v2</html>"));
    await (await caches.open(shellCacheName("v2"))).put("/assets/index-v2.js", new Response("app-v2"));

    // 1. Online navigation returns fresh v3 HTML immediately without mutating v2's atomic cached HTML.
    const onlineNav = await respondToShellFetch({
      decision: { kind: "navigate", pathname: "/" },
      request: new Request(`${ORIGIN}/`),
      caches,
      fetchFn: async () => new Response("<html>v3</html>", { status: 200 }),
      version: "v2",
    });
    expect(await onlineNav.text()).toBe("<html>v3</html>");
    expect(await (await (await caches.open(shellCacheName("v2"))).match(CANONICAL_SHELL_HTML))?.text()).toBe("<html>v2</html>");

    // 2. Brand-new asset referenced by v3 HTML before v3 SW finishes installing falls through to network.
    const uncachedNewAsset = await respondToShellFetch({
      decision: { kind: "immutable_asset", pathname: "/assets/index-v3.js" },
      request: new Request(`${ORIGIN}/assets/index-v3.js`),
      caches,
      fetchFn: async () => new Response("app-v3-from-net", { status: 200 }),
      version: "v2",
    });
    expect(await uncachedNewAsset.text()).toBe("app-v3-from-net");

    // 3. Still-open v1 page lazy-loading DocEditor-old.js after v2 activated gets it from retained v1 cache even offline.
    const retainedChunk = await respondToShellFetch({
      decision: { kind: "immutable_asset", pathname: "/assets/DocEditor-old.js" },
      request: new Request(`${ORIGIN}/assets/DocEditor-old.js`),
      caches,
      fetchFn: async () => {
        throw new Error("offline");
      },
      version: "v2",
    });
    expect(await retainedChunk.text()).toBe("editor-v1");

    // 4. Offline or 503 gateway navigation falls back to precached v2 index.html without a white screen.
    const offlineNav = await respondToShellFetch({
      decision: { kind: "navigate", pathname: "/" },
      request: new Request(`${ORIGIN}/`),
      caches,
      fetchFn: async () => {
        throw new Error("Failed to fetch");
      },
      version: "v2",
    });
    expect(await offlineNav.text()).toBe("<html>v2</html>");

    const gatewayDownNav = await respondToShellFetch({
      decision: { kind: "navigate", pathname: "/debug" },
      request: new Request(`${ORIGIN}/debug`),
      caches,
      fetchFn: async () => new Response("Bad Gateway", { status: 502 }),
      version: "v2",
    });
    expect(await gatewayDownNav.text()).toBe("<html>v2</html>");
  });
});
