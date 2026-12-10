/**
 * Pier root Service Worker (`/sw.js`, scope `/`).
 *
 * Compiled into a single self-contained script during `vite build` with the
 * content-addressed shell version and precache asset list injected at build time.
 */

import { registerPushHandlers, type PushServiceWorkerScope } from "./pushHooks.ts";
import {
  activateShellCache,
  classifyShellRequest,
  installShellCache,
  respondToShellFetch,
  type ShellCacheStorage,
} from "./shellCache.ts";

declare const PIER_SW_VERSION: string;
declare const PIER_SW_MANIFEST: readonly string[];

interface ExtendableEventLike {
  waitUntil(promise: Promise<unknown>): void;
}

interface FetchEventLike extends ExtendableEventLike {
  readonly request: Request;
  respondWith(response: Promise<Response> | Response): void;
}

interface MessageEventLike {
  readonly data: unknown;
  readonly ports?: readonly MessagePort[];
  readonly source?: { postMessage(message: unknown): void } | null;
}

interface ServiceWorkerScopeLike extends PushServiceWorkerScope {
  readonly location: { readonly origin: string };
  readonly caches: ShellCacheStorage;
  readonly clients: PushServiceWorkerScope["clients"] & { claim(): Promise<void> };
  skipWaiting(): Promise<void>;
  addEventListener(type: "install" | "activate", listener: (event: ExtendableEventLike) => void): void;
  addEventListener(type: "fetch", listener: (event: FetchEventLike) => void): void;
  addEventListener(type: "message", listener: (event: MessageEventLike) => void): void;
  addEventListener(type: string, listener: (event: unknown) => void): void;
}

const sw = globalThis as unknown as ServiceWorkerScopeLike;
const version = typeof PIER_SW_VERSION === "string" ? PIER_SW_VERSION : "dev";
const manifest = Array.isArray(PIER_SW_MANIFEST) ? PIER_SW_MANIFEST : [];
const precachedPaths = new Set<string>(manifest);

sw.addEventListener("install", (event: ExtendableEventLike) => {
  event.waitUntil(
    installShellCache(sw.caches, fetch.bind(globalThis), version, manifest).then(() => sw.skipWaiting()),
  );
});

sw.addEventListener("activate", (event: ExtendableEventLike) => {
  event.waitUntil(
    activateShellCache(sw.caches, version, 1).then(() => sw.clients.claim()),
  );
});

sw.addEventListener("fetch", (event: FetchEventLike) => {
  const { request } = event;
  const decision = classifyShellRequest({
    method: request.method,
    requestUrl: request.url,
    selfOrigin: sw.location.origin,
    mode: request.mode,
    precachedPaths,
  });
  if (decision.kind === "bypass") return;

  event.respondWith(
    respondToShellFetch({
      decision,
      request,
      caches: sw.caches,
      fetchFn: fetch.bind(globalThis),
      version,
    }),
  );
});

sw.addEventListener("message", (event: MessageEventLike) => {
  if (typeof event.data !== "object" || event.data === null || !("type" in event.data)) return;
  const { type } = event.data as { readonly type: unknown };
  if (type === "pier:sw:skip-waiting") {
    void sw.skipWaiting();
  } else if (type === "pier:sw:get-version") {
    const reply = { type: "pier:sw:version", version };
    event.ports?.[0]?.postMessage(reply);
    event.source?.postMessage(reply);
  }
});

registerPushHandlers(sw);
