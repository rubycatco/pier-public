/**
 * Serves the built web page (`packages/web/dist`) from the API's own origin,
 * so the page needs no CORS and no configuration to find the server.
 *
 * Negotiates precompressed `.br` and `.gz` sidecar files per RFC 9110 §12.5.3
 * and single byte-range requests per RFC 9110 §14.1.2 while preserving the
 * uncompressed resource's MIME type and cache policy.
 */

import type { Stats } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import { join, resolve, sep } from "node:path";

import type { Context, Hono, Next } from "hono";
import { getMimeType } from "hono/utils/mime";

import { resolveSingleByteRange } from "./byteRange.ts";
import {
  negotiateContentEncoding,
  PRECOMPRESSED_VARIANTS,
  type PrecompressedEncoding,
} from "./contentEncoding.ts";

/**
 * The page keeps its user's token in the browser, so it must not run anyone
 * else's script: everything it loads comes from this origin, and nothing may
 * frame it. Messages are shown as sanitized Markdown; this is the second lock.
 */
const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  // blob: is how attached images are shown: the page fetches them with its token and only it makes such URLs.
  "img-src 'self' data: blob:",
  "frame-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "object-src 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
  "form-action 'none'",
].join("; ");

/**
 * A path the page's own router handles: no file extension (even before trailing slashes), and not the API's, git's or
 * a probe's. `/p` was the retired public pages' (T-1361): its old links get the server's 404, not the sign-in page.
 */
const isPagePath = (path: string): boolean => {
  const trimmed = path.replace(/\/+$/, "");
  return !/^\/(api|git|healthz|readyz|p)(\/|$)/.test(path) && trimmed !== "/robots.txt" && !/\.[a-z0-9]+$/i.test(trimmed);
};

/** Precompressed sidecars are served only through content negotiation, never as direct URLs. */
const SIDECAR_EXTENSION = /\.(?:br|gz)$/i;

interface ContainedFile {
  readonly path: string;
  readonly stats: Stats;
}

interface ResolvedRequestCandidate {
  readonly path: string;
  readonly mustBeDirectory: boolean;
}

const isMissingFsError = (error: unknown): boolean => {
  if (!(error instanceof Error) || !("code" in error)) return false;
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ENOTDIR" || code === "ENAMETOOLONG" || code === "EISDIR";
};

function isInsideRoot(realRoot: string, candidate: string): boolean {
  return candidate.startsWith(`${realRoot}${sep}`);
}

/** Validates a URL pathname and resolves it inside `rootDir`, rejecting traversal, encoded sequences, and sidecars. */
function resolveRequestPath(rootDir: string, reqPath: string): ResolvedRequestCandidate | undefined {
  if (
    reqPath.includes("\0") ||
    reqPath.includes("%") ||
    reqPath.includes("\\") ||
    reqPath.includes("//") ||
    /(?:^|\/)\.{1,2}(?:$|\/)/.test(reqPath)
  ) {
    return undefined;
  }
  const trimmed = reqPath.replace(/\/+$/, "");
  if (SIDECAR_EXTENSION.test(trimmed)) return undefined;

  const relativePath = reqPath.replace(/^\/+/, "");
  const resolved = resolve(rootDir, relativePath);
  if (resolved !== rootDir && !isInsideRoot(rootDir, resolved)) return undefined;
  if (SIDECAR_EXTENSION.test(resolved)) return undefined;

  return {
    path: resolved,
    mustBeDirectory: reqPath.endsWith("/"),
  };
}

async function resolveContainedFile(realRoot: string, candidatePath: string): Promise<ContainedFile | undefined> {
  try {
    const fileStats = await stat(candidatePath);
    if (!fileStats.isFile()) return undefined;
    const realFile = await realpath(candidatePath);
    if (!isInsideRoot(realRoot, realFile)) return undefined;
    return { path: realFile, stats: fileStats };
  } catch (error: unknown) {
    if (isMissingFsError(error)) return undefined;
    throw error;
  }
}

async function resolveStaticTarget(
  realRoot: string,
  candidate: ResolvedRequestCandidate,
): Promise<ContainedFile | undefined> {
  try {
    const entryStats = await stat(candidate.path);
    if (candidate.mustBeDirectory && !entryStats.isDirectory()) return undefined;
    const targetPath = entryStats.isDirectory() ? join(candidate.path, "index.html") : candidate.path;
    return await resolveContainedFile(realRoot, targetPath);
  } catch (error: unknown) {
    if (isMissingFsError(error)) return undefined;
    throw error;
  }
}

async function readFileSlice(
  handle: Awaited<ReturnType<typeof open>>,
  start: number,
  length: number,
): Promise<Uint8Array<ArrayBuffer>> {
  const buffer = new Uint8Array(new ArrayBuffer(length));
  let offset = 0;
  while (offset < length) {
    const { bytesRead } = await handle.read(buffer, offset, length - offset, start + offset);
    if (bytesRead === 0) break;
    offset += bytesRead;
  }
  return offset === length ? buffer : buffer.subarray(0, offset);
}

async function respondWithNegotiatedFile(
  c: Context,
  realRoot: string,
  base: ContainedFile,
): Promise<Response | undefined> {
  const probed = await Promise.all(
    PRECOMPRESSED_VARIANTS.map(async (spec) => ({
      encoding: spec.encoding,
      file: await resolveContainedFile(realRoot, `${base.path}${spec.extension}`),
    })),
  );

  const variants = new Map<PrecompressedEncoding, ContainedFile>();
  const available: PrecompressedEncoding[] = [];
  for (const item of probed) {
    if (item.file !== undefined) {
      variants.set(item.encoding, item.file);
      available.push(item.encoding);
    }
  }

  // Every negotiated static response varies by Accept-Encoding so shared caches
  // distinguish compressed vs identity representations as well as 200 vs 406.
  c.header("Vary", "Accept-Encoding", { append: true });

  const selected = negotiateContentEncoding(c.req.header("accept-encoding"), available);
  if (selected === null) {
    if (c.req.method === "HEAD") {
      return c.body(null, 406);
    }
    c.header("Content-Type", "text/plain; charset=utf-8");
    return c.body("Not Acceptable", 406);
  }

  const chosen = selected === "identity" ? base : (variants.get(selected) ?? base);

  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(chosen.path, "r");
  } catch (error: unknown) {
    if (isMissingFsError(error)) return undefined;
    throw error;
  }

  try {
    const fileStats = await handle.stat();
    if (!fileStats.isFile()) return undefined;

    // Preserve the uncompressed asset's MIME type regardless of which encoded variant is served.
    c.header("Content-Type", getMimeType(base.path) ?? "application/octet-stream");
    c.header("Last-Modified", fileStats.mtime.toUTCString());
    c.header("Accept-Ranges", "bytes");
    if (selected !== "identity") {
      c.header("Content-Encoding", selected);
    }

    if (c.req.method === "HEAD") {
      c.header("Content-Length", String(fileStats.size));
      return c.body(null, 200);
    }

    const range = resolveSingleByteRange(c.req.header("range"), fileStats.size);
    if (range.kind === "unsatisfiable") {
      c.header("Content-Range", `bytes */${fileStats.size}`);
      return c.body(null, 416);
    }
    if (range.kind === "satisfiable") {
      const requestedLength = range.end - range.start + 1;
      const slice = await readFileSlice(handle, range.start, requestedLength);
      if (slice.byteLength === 0) {
        c.header("Content-Range", `bytes */${fileStats.size}`);
        return c.body(null, 416);
      }
      c.header("Content-Range", `bytes ${range.start}-${range.start + slice.byteLength - 1}/${fileStats.size}`);
      c.header("Content-Length", String(slice.byteLength));
      return c.body(slice, 206);
    }

    const bytes = await handle.readFile();
    c.header("Content-Length", String(bytes.byteLength));
    return c.body(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength), 200);
  } finally {
    await handle.close();
  }
}

export function serveWebPage<E extends object>(app: Hono<E>, webRoot: string): void {
  const canonicalRoot = resolve(webRoot);
  let cachedRealRoot: string | undefined;

  const getRealRoot = async (): Promise<string | undefined> => {
    if (cachedRealRoot !== undefined) return cachedRealRoot;
    try {
      cachedRealRoot = await realpath(canonicalRoot);
      return cachedRealRoot;
    } catch (error: unknown) {
      if (isMissingFsError(error)) return undefined;
      throw error;
    }
  };

  const serveTarget = async (c: Context, next: Next, fixedFile?: string): Promise<Response | void> => {
    if (c.finalized) return next();
    if (c.req.method !== "GET" && c.req.method !== "HEAD") return next();

    const realRoot = await getRealRoot();
    if (realRoot === undefined) return next();

    const candidate =
      fixedFile !== undefined
        ? { path: join(realRoot, fixedFile), mustBeDirectory: false }
        : resolveRequestPath(realRoot, c.req.path);
    if (candidate === undefined) return next();

    const base = await resolveStaticTarget(realRoot, candidate);
    if (base === undefined) return next();

    const response = await respondWithNegotiatedFile(c, realRoot, base);
    if (response === undefined) return next();
    return response;
  };

  app.use("*", async (c, next) => {
    await next();
    if (/^\/api(\/|$)/.test(c.req.path) || c.req.path === "/robots.txt") return;
    c.header("Content-Security-Policy", CONTENT_SECURITY_POLICY);
    c.header("X-Content-Type-Options", "nosniff");
    c.header("Referrer-Policy", "no-referrer");
    // Files under /assets carry a hash of their content in their name; everything else may change with the next build.
    if (c.res.status === 200 || c.res.status === 206) {
      c.header("Cache-Control", c.req.path.startsWith("/assets/") ? "public, max-age=31536000, immutable" : "no-cache");
    }
  });

  app.get("*", (c, next) => serveTarget(c, next));
  // Any other page path is the page itself, which decides what to show for it.
  app.get("*", (c, next) => (isPagePath(c.req.path) ? serveTarget(c, next, "index.html") : next()));
}

/** Asks crawlers to keep out of every route that is not the page: nothing here is meant to be indexed. */
const ROBOTS_TXT = ["User-agent: *", "Disallow: /api/", "Disallow: /auth/", "Disallow: /git/", "Disallow: /ws/", ""].join("\n");

/** `/robots.txt`, before the sign-in and whether or not the page is served. */
export function serveRobotsTxt<E extends object>(app: Hono<E>): void {
  app.get("/robots.txt", (c) =>
    new Response(c.req.method === "HEAD" ? null : ROBOTS_TXT, {
      status: 200,
      headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-cache", "x-content-type-options": "nosniff" },
    }),
  );
}
