import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliCompressSync, brotliDecompressSync, gunzipSync, gzipSync } from "node:zlib";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { ApiErrorResponse } from "@pier/shared/protocol";

import type { Database } from "../db/client.ts";
import { createPgliteDatabase, seedWorkspace } from "../db/testing.ts";
import { createApp } from "./app.ts";

const PAGE = "<!doctype html><title>Pier</title><!-- padded content so precompressed output is smaller than raw html -->";
const SCRIPT = "console.log('pier');\n".repeat(16);
const FONT_BYTES = new Uint8Array([0x77, 0x4f, 0x46, 0x32, 0x00, 0x01, 0x02, 0x03]);

/** The error code of a response the API answered itself. */
const errorCode = async (response: Response): Promise<string> => ((await response.json()) as ApiErrorResponse).error.code;

let database: Database;
let webRoot: string;
let outside: string;
let app: ReturnType<typeof createApp>;
beforeAll(async () => {
  database = await createPgliteDatabase();
  outside = await mkdtemp(join(tmpdir(), "pier-web-"));
  webRoot = join(outside, "dist");
  await mkdir(join(webRoot, "assets"), { recursive: true });
  await writeFile(join(webRoot, "index.html"), PAGE);
  await writeFile(join(webRoot, "index.html.br"), brotliCompressSync(PAGE));
  await writeFile(join(webRoot, "index.html.gz"), gzipSync(PAGE));
  await writeFile(join(webRoot, "assets", "app-3f9a.js"), SCRIPT);
  await writeFile(join(webRoot, "assets", "app-3f9a.js.br"), brotliCompressSync(SCRIPT));
  await writeFile(join(webRoot, "assets", "app-3f9a.js.gz"), gzipSync(SCRIPT));
  await writeFile(join(webRoot, "assets", "font-latin.woff2"), FONT_BYTES);
  await writeFile(join(webRoot, "favicon.svg"), "<svg/>");
  await writeFile(join(outside, "secret.txt"), "not for the web");
  await symlink(join(outside, "secret.txt"), join(webRoot, "escaped-link.txt"));
  app = createApp({ db: database.db, isDraining: () => false, webRoot });
});
afterAll(async () => {
  await database.close();
  await rm(outside, { recursive: true, force: true });
});

describe("the web page", () => {
  it("is served at the root, to be fetched again on every visit", async () => {
    const response = await app.request("/");

    expect([response.status, await response.text()]).toEqual([200, PAGE]);
    expect(response.headers.get("content-type")).toContain("text/html");
    expect(response.headers.get("cache-control")).toBe("no-cache");
  });

  it("is what any path of its own gets, so a reload keeps the place", async () => {
    for (const path of ["/c/general", "/login", "/apiary"]) {
      const response = await app.request(path);
      expect([path, response.status, await response.text()]).toEqual([path, 200, PAGE]);
      expect(response.headers.get("cache-control")).toBe("no-cache");
    }
  });

  it("comes with its files: those named after their content are kept for good, the rest are not", async () => {
    const script = await app.request("/assets/app-3f9a.js");
    const icon = await app.request("/favicon.svg");

    expect([script.status, await script.text()]).toEqual([200, SCRIPT]);
    expect(script.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect(script.headers.get("vary")).toBe("Accept-Encoding");
    expect([icon.status, icon.headers.get("cache-control"), icon.headers.get("vary")]).toEqual([
      200,
      "no-cache",
      "Accept-Encoding",
    ]);
  });

  it("negotiates precompressed br and gzip variants per RFC 9110 §12.5.3 while preserving MIME, cache policy, and Vary", async () => {
    const brScript = await app.request("/assets/app-3f9a.js", {
      headers: { "accept-encoding": "gzip, deflate, br" },
    });
    expect(brScript.status).toBe(200);
    expect(brScript.headers.get("content-encoding")).toBe("br");
    expect(brScript.headers.get("vary")).toBe("Accept-Encoding");
    expect(brScript.headers.get("accept-ranges")).toBe("bytes");
    expect(brScript.headers.get("content-type")).toContain("text/javascript");
    expect(brScript.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    const brBytes = Buffer.from(await brScript.arrayBuffer());
    expect(Number(brScript.headers.get("content-length"))).toBe(brBytes.byteLength);
    expect(brotliDecompressSync(brBytes).toString("utf8")).toBe(SCRIPT);

    // Higher q-value on gzip beats br; q=0 on br falls back to gzip.
    const gzipPreferred = await app.request("/assets/app-3f9a.js", {
      headers: { "accept-encoding": "gzip;q=1.0, br;q=0.5" },
    });
    expect(gzipPreferred.headers.get("content-encoding")).toBe("gzip");
    expect(gzipPreferred.headers.get("vary")).toBe("Accept-Encoding");
    expect(gunzipSync(Buffer.from(await gzipPreferred.arrayBuffer())).toString("utf8")).toBe(SCRIPT);

    const wildcardMinusBr = await app.request("/assets/app-3f9a.js", {
      headers: { "accept-encoding": "*;q=0.5, br;q=0" },
    });
    expect(wildcardMinusBr.headers.get("content-encoding")).toBe("gzip");
    expect(wildcardMinusBr.headers.get("vary")).toBe("Accept-Encoding");

    // Identity fallback (absent Accept-Encoding, br/gzip excluded without excluding identity, or identity preferred) carries Vary.
    for (const header of [undefined, "", "br;q=0, gzip;q=0", "identity;q=1, br;q=0.5"]) {
      const identityRes = await app.request(
        "/assets/app-3f9a.js",
        header === undefined ? undefined : { headers: { "accept-encoding": header } },
      );
      expect([header, identityRes.status, identityRes.headers.get("content-encoding")]).toEqual([header, 200, null]);
      expect(identityRes.headers.get("vary")).toBe("Accept-Encoding");
      expect(identityRes.headers.get("content-type")).toContain("text/javascript");
      expect(identityRes.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
      expect(await identityRes.text()).toBe(SCRIPT);
    }

    // Explicit exclusion of identity with no acceptable variant returns 406 with Vary: Accept-Encoding and no immutable cache header.
    const rejectedJs = await app.request("/assets/app-3f9a.js", {
      headers: { "accept-encoding": "*;q=0" },
    });
    expect(rejectedJs.status).toBe(406);
    expect(rejectedJs.headers.get("vary")).toBe("Accept-Encoding");
    expect(rejectedJs.headers.get("cache-control")).toBeNull();

    const rejectedHead = await app.request("/assets/app-3f9a.js", {
      method: "HEAD",
      headers: { "accept-encoding": "*;q=0" },
    });
    expect(rejectedHead.status).toBe(406);
    expect(rejectedHead.headers.get("vary")).toBe("Accept-Encoding");
    expect((await rejectedHead.arrayBuffer()).byteLength).toBe(0);

    // SPA routes (including trailing-slash routes like /debug/) serve precompressed index.html.
    for (const spaPath of ["/c/general", "/debug/"]) {
      const brPage = await app.request(spaPath, { headers: { "accept-encoding": "br, gzip" } });
      expect([spaPath, brPage.status, brPage.headers.get("content-encoding")]).toEqual([spaPath, 200, "br"]);
      expect(brPage.headers.get("vary")).toBe("Accept-Encoding");
      expect(brPage.headers.get("content-type")).toContain("text/html");
      expect(brPage.headers.get("cache-control")).toBe("no-cache");
      expect(brotliDecompressSync(Buffer.from(await brPage.arrayBuffer())).toString("utf8")).toBe(PAGE);
    }

    // HEAD returns negotiated headers and compressed Content-Length with an empty body.
    const headBr = await app.request("/assets/app-3f9a.js", {
      method: "HEAD",
      headers: { "accept-encoding": "br" },
    });
    expect(headBr.status).toBe(200);
    expect(headBr.headers.get("content-encoding")).toBe("br");
    expect(headBr.headers.get("vary")).toBe("Accept-Encoding");
    expect(headBr.headers.get("accept-ranges")).toBe("bytes");
    expect(Number(headBr.headers.get("content-length"))).toBe(brBytes.byteLength);
    expect((await headBr.arrayBuffer()).byteLength).toBe(0);

    // Identity-only assets (WOFF2) carry Vary: Accept-Encoding on 200 and return 406 when identity is excluded.
    const fontRes = await app.request("/assets/font-latin.woff2", {
      headers: { "accept-encoding": "br, gzip" },
    });
    expect(fontRes.status).toBe(200);
    expect(fontRes.headers.get("content-encoding")).toBeNull();
    expect(fontRes.headers.get("vary")).toBe("Accept-Encoding");
    expect(fontRes.headers.get("content-type")).toBe("font/woff2");
    expect(new Uint8Array(await fontRes.arrayBuffer())).toEqual(FONT_BYTES);

    const rejectedFont = await app.request("/assets/font-latin.woff2", {
      headers: { "accept-encoding": "br, identity;q=0" },
    });
    expect(rejectedFont.status).toBe(406);
    expect(rejectedFont.headers.get("vary")).toBe("Accept-Encoding");
    expect(rejectedFont.headers.get("cache-control")).toBeNull();

    // Direct and trailing-slash requests for .br/.gz sidecars (and file URLs with trailing slashes) return 404, never 200 or SPA HTML.
    for (const blocked of [
      "/assets/app-3f9a.js.br",
      "/assets/app-3f9a.js.br/",
      "/assets/app-3f9a.js.gz",
      "/assets/app-3f9a.js.gz/",
      "/index.html.br",
      "/index.html.br/",
      "/assets/app-3f9a.js/",
    ]) {
      const res = await app.request(blocked);
      expect([blocked, res.status, await errorCode(res)]).toEqual([blocked, 404, "NOT_FOUND"]);
      expect(res.headers.get("cache-control")).toBeNull();
    }
  });

  it("supports single byte-range 206 and 416 responses on both identity and precompressed representations", async () => {
    const rawLen = Buffer.byteLength(SCRIPT, "utf8");
    const rawSlice = await app.request("/assets/app-3f9a.js", {
      headers: { range: "bytes=4-7" },
    });
    expect(rawSlice.status).toBe(206);
    expect(rawSlice.headers.get("content-encoding")).toBeNull();
    expect(rawSlice.headers.get("vary")).toBe("Accept-Encoding");
    expect(rawSlice.headers.get("accept-ranges")).toBe("bytes");
    expect(rawSlice.headers.get("content-range")).toBe(`bytes 4-7/${rawLen}`);
    expect(rawSlice.headers.get("content-length")).toBe("4");
    expect(rawSlice.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect(await rawSlice.text()).toBe(SCRIPT.slice(4, 8));

    // Large end or suffix values (e.g. int64 max) clamp to the selected representation length (206).
    const clampedEnd = await app.request("/assets/app-3f9a.js", {
      headers: { range: "bytes=4-9223372036854775807" },
    });
    expect(clampedEnd.status).toBe(206);
    expect(clampedEnd.headers.get("content-range")).toBe(`bytes 4-${rawLen - 1}/${rawLen}`);
    expect(clampedEnd.headers.get("content-length")).toBe(String(rawLen - 4));
    expect(await clampedEnd.text()).toBe(SCRIPT.slice(4));

    const clampedSuffix = await app.request("/assets/app-3f9a.js", {
      headers: { range: "bytes=-9223372036854775807" },
    });
    expect(clampedSuffix.status).toBe(206);
    expect(clampedSuffix.headers.get("content-range")).toBe(`bytes 0-${rawLen - 1}/${rawLen}`);
    expect(clampedSuffix.headers.get("content-length")).toBe(String(rawLen));
    expect(await clampedSuffix.text()).toBe(SCRIPT);

    const rawOutOfBounds = await app.request("/assets/app-3f9a.js", {
      headers: { range: `bytes=${rawLen}-` },
    });
    expect(rawOutOfBounds.status).toBe(416);
    expect(rawOutOfBounds.headers.get("content-range")).toBe(`bytes */${rawLen}`);
    expect(rawOutOfBounds.headers.get("vary")).toBe("Accept-Encoding");
    expect(rawOutOfBounds.headers.get("cache-control")).toBeNull();
    expect((await rawOutOfBounds.arrayBuffer()).byteLength).toBe(0);

    // Byte ranges on a compressed representation slice the selected .br representation by its exact byte length.
    const fullBr = brotliCompressSync(SCRIPT);
    const part1 = await app.request("/assets/app-3f9a.js", {
      headers: { "accept-encoding": "br", range: "bytes=0-7" },
    });
    const part2 = await app.request("/assets/app-3f9a.js", {
      headers: { "accept-encoding": "br", range: "bytes=8-" },
    });
    expect(part1.status).toBe(206);
    expect(part1.headers.get("content-encoding")).toBe("br");
    expect(part1.headers.get("vary")).toBe("Accept-Encoding");
    expect(part1.headers.get("content-range")).toBe(`bytes 0-7/${fullBr.byteLength}`);
    expect(part1.headers.get("content-length")).toBe("8");
    expect(part2.status).toBe(206);
    expect(part2.headers.get("content-encoding")).toBe("br");
    expect(part2.headers.get("content-range")).toBe(`bytes 8-${fullBr.byteLength - 1}/${fullBr.byteLength}`);
    const reassembled = Buffer.concat([
      Buffer.from(await part1.arrayBuffer()),
      Buffer.from(await part2.arrayBuffer()),
    ]);
    expect(brotliDecompressSync(reassembled).toString("utf8")).toBe(SCRIPT);

    const brOutOfBounds = await app.request("/assets/app-3f9a.js", {
      headers: { "accept-encoding": "br", range: `bytes=${fullBr.byteLength}-` },
    });
    expect(brOutOfBounds.status).toBe(416);
    expect(brOutOfBounds.headers.get("content-encoding")).toBe("br");
    expect(brOutOfBounds.headers.get("content-range")).toBe(`bytes */${fullBr.byteLength}`);
    expect(brOutOfBounds.headers.get("vary")).toBe("Accept-Encoding");
  });

  it("may load and talk to nothing but its own origin, and may not be framed", async () => {
    for (const path of ["/", "/assets/app-3f9a.js", "/c/general"]) {
      const response = await app.request(path);
      const policy = response.headers.get("content-security-policy") ?? "";
      expect(policy.split("; ")).toEqual(
        expect.arrayContaining([
          "default-src 'self'",
          "frame-src 'self'",
          "frame-ancestors 'none'",
          "object-src 'none'",
          "base-uri 'none'",
        ]),
      );
      expect(policy).not.toMatch(/script-src|https?:|\*/);
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
      expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    }
  });

  it("is not given in place of a file that does not exist", async () => {
    for (const path of ["/assets/gone.js", "/missing.png"]) {
      const response = await app.request(path);
      expect([path, response.status, await errorCode(response)]).toEqual([path, 404, "NOT_FOUND"]);
      // Its name may be given to a file by the next build: nothing may remember that it was missing.
      expect(response.headers.get("cache-control")).toBeNull();
    }
  });

  it("gives nothing from outside its directory", async () => {
    for (const path of ["/../secret.txt", "/%2e%2e/secret.txt", "/..%2fsecret.txt", "/assets/../../secret.txt", "/escaped-link.txt"]) {
      const body = await (await app.request(path)).text();
      expect([path, body.includes("not for the web")]).toEqual([path, false]);
    }
  });

  it("is only answered to GET", async () => {
    expect((await app.request("/", { method: "POST" })).status).toBe(404);
  });
});

describe("the API, with the web page beside it", () => {
  it("still answers its own paths itself, in JSON", async () => {
    const { owner } = await database.db.transaction(seedWorkspace);

    const unknown = await app.request("/api/nothing-here", { headers: { authorization: `Bearer ${owner.token}` } });
    expect([unknown.status, await errorCode(unknown)]).toEqual([404, "NOT_FOUND"]);
    // What is said about the page is not said about the API's answers.
    expect([unknown.headers.get("content-security-policy"), unknown.headers.get("cache-control")]).toEqual([null, null]);
    expect((await app.request("/api/inbox")).status).toBe(401);
    expect(await (await app.request("/healthz")).json()).toEqual({ status: "ok" });
    expect((await app.request("/api")).status).toBe(401);
  });

  it("answers the retired public pages' old addresses with its 404, never with the page or a Doc (T-1361)", async () => {
    const token = "old-public-page-token-not-a-real-one";
    for (const path of ["/p", "/p/", `/p/${token}`, `/p/${token}.txt`, `/p/${token}/extra`]) {
      for (const method of ["GET", "HEAD"]) {
        const answer = await app.request(path, { method, headers: { accept: "text/html" } });
        const body = await answer.text();
        expect([path, method, answer.status]).toEqual([path, method, 404]);
        expect(answer.headers.get("content-type") ?? "").not.toContain("text/html");
        expect(body).not.toContain(PAGE);
        if (method === "GET") expect(JSON.parse(body)).toMatchObject({ error: { code: "NOT_FOUND" } });
      }
    }
  });

  it("tells crawlers to keep out of the API, sign-in, git and sockets, and names no other path", async () => {
    for (const server of [app, createApp({ db: database.db, isDraining: () => false })]) {
      const robots = await server.request("/robots.txt");
      expect([robots.status, await robots.text()]).toEqual([200, "User-agent: *\nDisallow: /api/\nDisallow: /auth/\nDisallow: /git/\nDisallow: /ws/\n"]);
      expect(robots.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    }
  });

  it("is not answered with the page under git's paths, whether or not this server keeps repositories", async () => {
    const answer = await app.request("/git/memory/scout.git/info/refs");

    expect(answer.status).toBe(404);
    expect(answer.headers.get("content-type")).not.toContain("text/html");
  });
});

describe("a server without a built web page", () => {
  it("is the API alone", async () => {
    const apiOnly = createApp({ db: database.db, isDraining: () => false });

    const response = await apiOnly.request("/");

    expect([response.status, await errorCode(response)]).toEqual([404, "NOT_FOUND"]);
  });
});
