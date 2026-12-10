import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { ApiErrorResponse } from "@pier/shared/protocol";

import type { Database } from "../db/client.ts";
import { createPgliteDatabase, seedWorkspace } from "../db/testing.ts";
import { createApp } from "./app.ts";

const PAGE = "<!doctype html><title>Pier</title>";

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
  await writeFile(join(webRoot, "assets", "app-3f9a.js"), "console.log('pier')");
  await writeFile(join(webRoot, "favicon.svg"), "<svg/>");
  await writeFile(join(outside, "secret.txt"), "not for the web");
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

    expect([script.status, await script.text()]).toEqual([200, "console.log('pier')"]);
    expect(script.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect([icon.status, icon.headers.get("cache-control")]).toEqual([200, "no-cache"]);
  });

  it("may load and talk to nothing but its own origin, and may not be framed", async () => {
    for (const path of ["/", "/assets/app-3f9a.js", "/c/general"]) {
      const response = await app.request(path);
      const policy = response.headers.get("content-security-policy") ?? "";
      expect(policy.split("; ")).toEqual(
        expect.arrayContaining([
          "default-src 'self'",
          "frame-src 'self' data:",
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
    for (const path of ["/../secret.txt", "/%2e%2e/secret.txt", "/..%2fsecret.txt", "/assets/../../secret.txt"]) {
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
