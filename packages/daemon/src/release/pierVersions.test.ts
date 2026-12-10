import { describe, expect, it, vi } from "vitest";

import { RUN_ID_HEADER, underServer } from "@pier/shared/protocol";

import { pierVersions, serverReleaseOf, type PierVersionsOptions } from "./pierVersions.ts";

const A = "a".repeat(40);
const B = "b".repeat(40);
const C = "c".repeat(40);
const RUN = "5e000000-0000-4000-8000-000000000001";

/** A server whose answers the test decides, one request at a time; what was asked is kept. */
function server() {
  const requests: { url: URL; headers: Record<string, string> }[] = [];
  const pending: { url: URL; answer: (body: unknown, status?: number) => void; fail: () => void }[] = [];
  const fetchFn = ((input: URL, init?: RequestInit) => {
    const url = new URL(input);
    requests.push({ url, headers: (init?.headers ?? {}) as Record<string, string> });
    return new Promise<Response>((resolve, reject) => {
      pending.push({
        url,
        answer: (body, status = 200) => resolve(new Response(JSON.stringify(body), { status })),
        fail: () => reject(new TypeError("fetch failed")),
      });
    });
  }) as typeof fetch;
  const next = async (path: string) => {
    await vi.waitFor(() => expect(pending.some((each) => each.url.pathname === path)).toBe(true));
    const index = pending.findIndex((each) => each.url.pathname === path);
    return pending.splice(index, 1)[0]!;
  };
  return { fetch: fetchFn, requests, next, asked: (path: string) => requests.filter((request) => request.url.pathname === path).length };
}

const options = (fake: ReturnType<typeof server>, more: Partial<PierVersionsOptions> = {}): PierVersionsOptions => ({
  serverUrl: "http://pier.test",
  runnerToken: "runner-token",
  daemon: { version: "0.1.0", sha: undefined },
  fetch: fake.fetch,
  ...more,
});

describe("what the server runs", () => {
  it("is what /api/version names: a release, one that names no commit, or none", () => {
    expect(serverReleaseOf({ version: "v1.2.0", commit: A })).toEqual({ version: "v1.2.0", commit: A });
    expect(serverReleaseOf({ version: "v1.2.0" })).toEqual({ version: "v1.2.0" });
    expect(serverReleaseOf({ product: "pier", api_majors: [1] })).toBeNull();
    expect(serverReleaseOf({ version: "v1 <pier-x>", commit: A })).toBeNull();
  });

  it("is asked on each connection, and is still to come, not waited for, until the server answers", async () => {
    const fake = server();
    const versions = pierVersions(options(fake));

    expect(versions.server()).toEqual({ state: "pending" });
    versions.refresh();
    expect(versions.server()).toEqual({ state: "pending" });
    (await fake.next("/api/version")).answer({ version: "v1.2.0", commit: A });

    await vi.waitFor(() => expect(versions.server()).toEqual({ state: "known", value: { version: "v1.2.0", commit: A } }));
    expect(fake.asked("/api/version")).toBe(1);
  });

  it("is asked again five minutes after it could not be had, though the connection stays", async () => {
    let clock = 0;
    const fake = server();
    const versions = pierVersions(options(fake, { now: () => clock }));
    versions.refresh();
    (await fake.next("/api/version")).fail();
    await vi.waitFor(() => expect(versions.server()).toEqual({ state: "failed" }));

    clock = 4 * 60_000;
    expect(versions.server()).toEqual({ state: "failed" });
    expect(fake.asked("/api/version")).toBe(1);

    clock = 5 * 60_000;
    expect(versions.server()).toEqual({ state: "pending" });
    (await fake.next("/api/version")).answer({ version: "v1.2.0", commit: A });
    await vi.waitFor(() => expect(versions.server()).toMatchObject({ state: "known" }));
  });
});

describe("the server's changes between two deployments", () => {
  it("are asked as the Run, for agents, and asked only once", async () => {
    const fake = server();
    const versions = pierVersions(options(fake));

    expect(versions.changes(RUN, A, B)).toEqual({ state: "pending" });
    const request = await fake.next("/api/changelog");
    request.answer({ commit: B, continuous: true, entries: [{ pr: 1, text: "New.", audience: "agent" }] });

    await vi.waitFor(() =>
      expect(versions.changes(RUN, A, B)).toEqual({ state: "known", value: { commit: B, continuous: true, entries: [{ pr: 1, text: "New.", audience: "agent" }] } }),
    );
    expect(fake.asked("/api/changelog")).toBe(1);
    expect(request.url.search).toBe(`?since=${A}&audience=agent`);
    expect(fake.requests[0]?.headers).toEqual({ authorization: "Bearer runner-token", [RUN_ID_HEADER]: RUN });
  });

  it("are asked for each starting point on its own", async () => {
    const fake = server();
    const versions = pierVersions(options(fake));

    versions.changes(RUN, A, B);
    (await fake.next("/api/changelog")).answer({ commit: B, continuous: true, entries: [{ pr: 2, text: "Two." }, { pr: 1, text: "One." }] });
    versions.changes(RUN, C, B);
    (await fake.next("/api/changelog")).answer({ commit: B, continuous: true, entries: [{ pr: 2, text: "Two." }] });

    await vi.waitFor(() => expect(versions.changes(RUN, A, B)).toMatchObject({ value: { entries: [{ pr: 2 }, { pr: 1 }] } }));
    await vi.waitFor(() => expect(versions.changes(RUN, C, B)).toMatchObject({ value: { entries: [{ pr: 2 }] } }));
  });

  it("are another deployment's when the server was deployed again meanwhile: not kept, and the server's version is asked again", async () => {
    const fake = server();
    const versions = pierVersions(options(fake));

    versions.changes(RUN, A, B);
    (await fake.next("/api/changelog")).answer({ commit: C, continuous: true, entries: [] });

    await vi.waitFor(() => expect(versions.changes(RUN, A, B)).toEqual({ state: "failed" }));
    (await fake.next("/api/version")).answer({ version: "v1.3.0", commit: C });
    await vi.waitFor(() => expect(versions.server()).toEqual({ state: "known", value: { version: "v1.3.0", commit: C } }));
  });

  it("that could not be had are not asked again for five minutes", async () => {
    let clock = 0;
    const fake = server();
    const versions = pierVersions(options(fake, { now: () => clock }));

    versions.changes(RUN, A, B);
    (await fake.next("/api/changelog")).answer({ error: { code: "UNAUTHENTICATED" } }, 401);
    await vi.waitFor(() => expect(versions.changes(RUN, A, B)).toEqual({ state: "failed" }));
    clock = 60_000;
    expect(versions.changes(RUN, A, B)).toEqual({ state: "failed" });
    expect(fake.asked("/api/changelog")).toBe(1);

    clock = 5 * 60_000;
    expect(versions.changes(RUN, A, B)).toEqual({ state: "pending" });
    expect(fake.asked("/api/changelog")).toBe(2);
  });
});

describe("an instance served under a path", () => {
  it("is asked under that path", async () => {
    expect(underServer("https://host/pier/", "/api/version").href).toBe("https://host/pier/api/version");
    expect(underServer("https://host/pier", "/api/changelog").href).toBe("https://host/pier/api/changelog");
    expect(underServer("http://127.0.0.1:3000", "/api/version").href).toBe("http://127.0.0.1:3000/api/version");

    const fake = server();
    const versions = pierVersions(options(fake, { serverUrl: "https://host/pier/" }));
    versions.refresh();
    versions.changes(RUN, A, B);
    await fake.next("/pier/api/version");
    await fake.next("/pier/api/changelog");
  });
});
