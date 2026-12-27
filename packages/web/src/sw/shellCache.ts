/**
 * Static shell caching for Pier's Service Worker.
 *
 * Only the built static shell (HTML entry, content-hashed JS/CSS/WOFF2 bundles,
 * icons, and web app manifest) ever enters Cache Storage. Every `/api/*`,
 * `/ws/*`, `/auth/*`, `/git/*`, `/pair/*`, `/healthz`, and `/readyz` request
 * bypasses the worker completely, so nothing the server says to a signed-in
 * reader ever rests in Cache Storage.
 *
 * One thing it says does rest in this browser, and the page keeps that itself,
 * never the worker (T-2117): the inbox with its short previews, the
 * Board's Tasks, and the channels looked at last, in IndexedDB, so that opening
 * Pier shows them at once. They are for one sign-in and are deleted when it ends
 * (`../kept/kept.ts`). What is said in direct conversations, Docs and attachments
 * are not kept; keeping any of them needs the owner's word first.
 *
 * Each build gets an atomic cache named `pier-shell-<version>`. A plain navigation
 * to the app (`/`, `/index.html`) gets this worker's cached `/index.html` at once,
 * so a phone that reopens Pier shows the page without waiting for a new
 * connection (T-579); the network request still goes out, only to warm the
 * connection. Other page entries (`/debug`), a navigation asking for the network
 * with `?pier-shell=network` (the app's Reload buttons), and a cache miss try the
 * network first and fall back to the precached `/index.html` when offline or when
 * a gateway answers 502/503/504. On activation we retain at most one prior `pier-shell-*` cache
 * so a still-open tab from the previous deploy can finish lazy-loading chunks
 * (such as the Doc editor) without a 404 before its next navigation.
 */

export const SHELL_CACHE_PREFIX = "pier-shell-";
export const CANONICAL_SHELL_HTML = "/index.html";
export const DEFAULT_NAVIGATION_TIMEOUT_MS = 3_000;
/** Query parameter a navigation carries to skip the cached shell and load the page from the network. */
export const NETWORK_SHELL_PARAM = "pier-shell";
export const NETWORK_SHELL_VALUE = "network";
const CACHE_FIRST_PATHS: ReadonlySet<string> = new Set(["/", CANONICAL_SHELL_HTML]);

const KNOWN_PAGE_ENTRY_PATHS: ReadonlySet<string> = new Set(["/", "/index.html", "/debug", "/debug/"]);
const SERVER_ROUTE_PREFIX = /^\/(api|ws|auth|git|pair|p|healthz|readyz)(\/|$)/;

export const shellCacheName = (version: string): string => `${SHELL_CACHE_PREFIX}${version}`;

/** True only for URL pathnames that serve Pier's web application shell. */
export const isKnownPageEntryPath = (pathname: string): boolean => KNOWN_PAGE_ENTRY_PATHS.has(pathname);

export type ShellRouteDecision =
  | { readonly kind: "bypass" }
  | {
      readonly kind: "navigate";
      readonly pathname: string;
      /** Serve this worker's cached shell first; the network only warms the connection. */
      readonly cacheFirst: boolean;
    }
  | { readonly kind: "immutable_asset"; readonly pathname: string }
  | { readonly kind: "precached_static"; readonly pathname: string };

export interface ClassifyShellRequestInput {
  readonly method: string;
  readonly requestUrl: string;
  readonly selfOrigin: string;
  readonly mode: string;
  readonly precachedPaths: ReadonlySet<string>;
}

/**
 * Decides whether the Service Worker should intercept a fetch or leave it untouched
 * for the browser's native network stack.
 */
export function classifyShellRequest(input: ClassifyShellRequestInput): ShellRouteDecision {
  if (input.method !== "GET") return { kind: "bypass" };

  let url: URL;
  try {
    url = new URL(input.requestUrl);
  } catch {
    return { kind: "bypass" };
  }
  if (url.origin !== input.selfOrigin) return { kind: "bypass" };

  const { pathname } = url;
  if (pathname === "/sw.js" || SERVER_ROUTE_PREFIX.test(pathname)) {
    return { kind: "bypass" };
  }

  if (input.mode === "navigate") {
    if (!isKnownPageEntryPath(pathname)) return { kind: "bypass" };
    const cacheFirst = CACHE_FIRST_PATHS.has(pathname) && url.searchParams.get(NETWORK_SHELL_PARAM) !== NETWORK_SHELL_VALUE;
    return { kind: "navigate", pathname, cacheFirst };
  }

  if (pathname.startsWith("/assets/")) {
    return { kind: "immutable_asset", pathname };
  }

  if (input.precachedPaths.has(pathname) && pathname !== CANONICAL_SHELL_HTML) {
    return { kind: "precached_static", pathname };
  }

  return { kind: "bypass" };
}

/** Minimal subset of `Cache` used by the static shell cache, kept narrow for deterministic unit tests. */
export interface ShellCache {
  match(request: RequestInfo | URL): Promise<Response | undefined>;
  put(request: RequestInfo | URL, response: Response): Promise<void>;
}

/** Minimal subset of `CacheStorage` used by the static shell cache. */
export interface ShellCacheStorage {
  open(cacheName: string): Promise<ShellCache>;
  keys(): Promise<string[]>;
  delete(cacheName: string): Promise<boolean>;
}

/**
 * Precaches every asset of one build into `pier-shell-<version>` atomically during `install`.
 * Unhashed resources (`/index.html`, `/manifest.webmanifest`, icons) bypass the browser's HTTP
 * cache via `cache: "reload"` so an older cached file cannot poison a new shell version.
 * Content-hashed `/assets/*` files are copied directly from an existing `pier-shell-*` cache
 * when already present, avoiding redundant downloads for unchanged vendor, font, and page chunks.
 */
export async function installShellCache(
  caches: ShellCacheStorage,
  fetchFn: typeof fetch,
  version: string,
  manifestPaths: readonly string[],
): Promise<void> {
  const currentName = shellCacheName(version);
  const priorKeys = (await caches.keys())
    .filter((key) => key.startsWith(SHELL_CACHE_PREFIX) && key !== currentName)
    .toReversed();
  const priorCaches = await Promise.all(priorKeys.map((key) => caches.open(key)));
  const cache = await caches.open(currentName);
  const uniquePaths = [...new Set([CANONICAL_SHELL_HTML, ...manifestPaths.filter((path) => path !== "/")])];

  await Promise.all(
    uniquePaths.map(async (path) => {
      const hashed = path.startsWith("/assets/");
      if (hashed) {
        for (const prior of priorCaches) {
          const reused = await prior.match(path);
          if (reused !== undefined && reused.ok) {
            await cache.put(path, reused.clone());
            return;
          }
        }
      }
      const response = await fetchFn(path, {
        credentials: "same-origin",
        ...(hashed ? {} : { cache: "reload" }),
      });
      if (!response.ok) {
        throw new Error(`Failed to precache ${path} (HTTP ${response.status}).`);
      }
      await cache.put(path, response);
    }),
  );
}

/**
 * Purges obsolete `pier-shell-*` caches on `activate`, keeping `currentVersion` and at most
 * `retainedPriorCount` immediately preceding shell cache(s) so still-open tabs from the last
 * build can lazy-load their remaining chunks cleanly. Non-shell caches are never touched.
 */
export async function activateShellCache(
  caches: ShellCacheStorage,
  currentVersion: string,
  retainedPriorCount = 1,
): Promise<readonly string[]> {
  const currentName = shellCacheName(currentVersion);
  const keys = await caches.keys();
  const priorShellKeys = keys.filter((key) => key.startsWith(SHELL_CACHE_PREFIX) && key !== currentName);
  const keepCount = Math.max(0, retainedPriorCount);
  const toDelete = keepCount === 0 ? priorShellKeys : priorShellKeys.slice(0, Math.max(0, priorShellKeys.length - keepCount));
  await Promise.all(toDelete.map((key) => caches.delete(key)));
  return toDelete;
}

const isGatewayUnavailable = (status: number): boolean => status === 502 || status === 503 || status === 504;

async function matchAcrossRetainedShellCaches(
  caches: ShellCacheStorage,
  currentVersion: string,
  pathname: string,
): Promise<Response | undefined> {
  const currentName = shellCacheName(currentVersion);
  const currentCache = await caches.open(currentName);
  const hit = await currentCache.match(pathname);
  if (hit !== undefined) return hit.clone();

  const keys = await caches.keys();
  const priorShellKeys = keys.filter((key) => key.startsWith(SHELL_CACHE_PREFIX) && key !== currentName).toReversed();
  for (const key of priorShellKeys) {
    const prior = await caches.open(key);
    const fallback = await prior.match(pathname);
    if (fallback !== undefined) return fallback.clone();
  }
  return undefined;
}

/** This worker's own cached `/index.html`, or undefined when it is missing or the cache cannot be read. */
async function matchCurrentShell(caches: ShellCacheStorage, version: string): Promise<Response | undefined> {
  try {
    const hit = await (await caches.open(shellCacheName(version))).match(CANONICAL_SHELL_HTML);
    return hit?.ok === true ? hit.clone() : undefined;
  } catch {
    return undefined;
  }
}

function raceNavigationTimeout(fetchPromise: Promise<Response>, timeoutMs: number): Promise<Response> {
  if (timeoutMs <= 0) return fetchPromise;
  return new Promise<Response>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Navigation network request timed out.")), timeoutMs);
    fetchPromise.then(
      (response) => {
        clearTimeout(timer);
        resolve(response);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

export interface RespondToShellFetchInput {
  readonly decision: Exclude<ShellRouteDecision, { readonly kind: "bypass" }>;
  readonly request: Request;
  readonly caches: ShellCacheStorage;
  readonly fetchFn: typeof fetch;
  readonly version: string;
  readonly navigationTimeoutMs?: number | undefined;
}

/** Serves a classified static-shell or navigation request according to its caching policy. */
export async function respondToShellFetch(input: RespondToShellFetchInput): Promise<Response> {
  const { decision, request, caches, fetchFn, version, navigationTimeoutMs = DEFAULT_NAVIGATION_TIMEOUT_MS } = input;

  if (decision.kind === "immutable_asset") {
    const cached = await matchAcrossRetainedShellCaches(caches, version, decision.pathname);
    if (cached !== undefined) return cached;
    return fetchFn(request);
  }

  if (decision.kind === "precached_static") {
    const current = await caches.open(shellCacheName(version));
    const cached = await current.match(decision.pathname);
    if (cached !== undefined) return cached.clone();
    return fetchFn(request);
  }

  if (decision.cacheFirst) {
    const cached = await matchCurrentShell(caches, version);
    if (cached !== undefined) {
      // Opens the connection the page's first API calls reuse; its HTML is not cached or shown.
      fetchFn(request).then(
        (response) => response.body?.cancel().catch(() => undefined),
        () => undefined,
      );
      return cached;
    }
  }

  try {
    const networkResponse = await raceNavigationTimeout(fetchFn(request), navigationTimeoutMs);
    if (!isGatewayUnavailable(networkResponse.status)) return networkResponse;
    const fallback = await matchAcrossRetainedShellCaches(caches, version, CANONICAL_SHELL_HTML);
    return fallback ?? networkResponse;
  } catch (error) {
    const fallback = await matchAcrossRetainedShellCaches(caches, version, CANONICAL_SHELL_HTML);
    if (fallback !== undefined) return fallback;
    throw error;
  }
}
