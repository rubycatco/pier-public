import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { formatVersionReport, versionReport } from "./version.ts";

const A = "a".repeat(40);
const B = "b".repeat(40);
const C = "c".repeat(40);
const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

/** A server and daemon that answer by path; what was asked is kept, with how. */
function answering(routes: Record<string, unknown>) {
  const asked: { url: string; method: string; authorization: string | undefined }[] = [];
  const fetchFn = (async (input: URL, init?: RequestInit) => {
    const url = new URL(input);
    asked.push({ url: url.href, method: init?.method ?? "GET", authorization: (init?.headers as Record<string, string> | undefined)?.authorization });
    const body = routes[url.pathname];
    if (body === undefined) throw new TypeError("fetch failed");
    return new Response(JSON.stringify(body), { status: 200 });
  }) as typeof fetch;
  return { fetch: fetchFn, asked };
}

const packaged = (sha: string) => ({ version: `0.1.0+${sha.slice(0, 12)}`, sha, from_checkout: false });
let inRun: NodeJS.ProcessEnv;
beforeEach(() => {
  const directory = home();
  writeFileSync(join(directory, "authorization"), "Authorization: Bearer run-token\n");
  inRun = { PIER_PROXY_URL: "http://127.0.0.1:4100", PIER_STATE_DIR: directory };
});

describe("pier --version in a Run", () => {
  it("names this command, the daemon that runs the Run, and the server, through the Run's proxy", async () => {
    const server = answering({
      "/api/version": { product: "pier", api_majors: [1], capabilities: [], version: "v1.2.0", commit: A, built_at: "2026-12-07T10:00:00.000Z" },
      "/local/version": { version: `0.1.0+${A.slice(0, 12)}`, sha: A },
    });

    const report = await versionReport({ env: inRun, cli: packaged(A), fetch: server.fetch });

    expect(report.notes).toEqual([]);
    expect(formatVersionReport(report)).toBe(`CLI     0.1.0+aaaaaaaaaaaa
daemon  0.1.0+aaaaaaaaaaaa
server  v1.2.0 (aaaaaaa), built 2026-12-07T10:00:00.000Z`);
    expect(server.asked).toEqual([
      { url: "http://127.0.0.1:4100/api/version", method: "GET", authorization: "Bearer run-token" },
      { url: "http://127.0.0.1:4100/local/version", method: "POST", authorization: "Bearer run-token" },
    ]);
  });

  it("says that commands may not work yet when the daemon is from an earlier deployment that the server has changes for agents since", async () => {
    const server = answering({
      "/api/version": { product: "pier", api_majors: [1], capabilities: [], version: "v1.2.0", commit: B },
      "/local/version": { version: `0.1.0+${A.slice(0, 12)}`, sha: A },
      "/api/changelog": { commit: B, continuous: true, entries: [{ pr: 7, text: "pier wake.", audience: "agent" }] },
    });

    const report = await versionReport({ env: inRun, cli: packaged(A), fetch: server.fetch });

    expect(report.notes).toEqual([
      "The daemon was built from an earlier deployment of the server: commands among the server's changes since then may not work here yet.",
    ]);
    expect(server.asked.at(-1)?.url).toBe(`http://127.0.0.1:4100/api/changelog?since=${A}&audience=agent`);
  });

  it("says only that they differ when the server has no record of the daemon's commit", async () => {
    const server = answering({
      "/api/version": { product: "pier", api_majors: [1], capabilities: [], version: "v1.2.0", commit: B },
      "/local/version": { version: "0.0.0", sha: C },
      "/api/changelog": { commit: B, continuous: false, entries: [{ pr: 7, text: "pier wake." }] },
    });

    const report = await versionReport({ env: inRun, cli: { version: "0.0.0", from_checkout: true }, fetch: server.fetch });

    // The command's commit is not known: it disagrees with nothing.
    expect(report.notes).toEqual(["The daemon and the server were built from different commits."]);
    expect(formatVersionReport(report)).toContain("CLI     0.0.0, from a checkout\ndaemon  0.0.0 (ccccccc)\n");
  });

  it("names each build as measured when this command is another package than the daemon's", async () => {
    const server = answering({
      "/api/version": { product: "pier", api_majors: [1], capabilities: [], version: "v1.2.0", commit: A },
      "/local/version": { version: `0.1.0+${A.slice(0, 12)}`, sha: A },
    });

    const report = await versionReport({ env: inRun, cli: packaged(B), fetch: server.fetch });

    expect(report.cli.sha).toBe(B);
    expect(report.daemon?.sha).toBe(A);
    expect(report.notes).toEqual(["This command and the daemon were built from different commits."]);
  });

  it("still names this command when the Run's key cannot be read, and signs in as nobody else", async () => {
    rmSync(join(inRun.PIER_STATE_DIR ?? "", "authorization"));
    const refusing: (string | undefined)[] = [];
    const fetchFn = (async (_input: URL, init?: RequestInit) => {
      refusing.push((init?.headers as Record<string, string> | undefined)?.authorization);
      return new Response("{}", { status: 401 });
    }) as typeof fetch;

    const report = await versionReport({ env: { ...inRun, PIER_TOKEN: "a-person", PIER_HOME: home(runner) }, cli: packaged(A), fetch: fetchFn });

    expect(formatVersionReport(report)).toBe("CLI     0.1.0+aaaaaaaaaaaa\ndaemon  unknown\nserver  unknown");
    expect(refusing).toEqual([undefined, undefined]);
  });
});

const home = (runner?: unknown): string => {
  const directory = mkdtempSync(join(tmpdir(), "pier-version-"));
  homes.push(directory);
  if (runner !== undefined) writeFileSync(join(directory, "runner.json"), JSON.stringify(runner));
  return directory;
};
const runner = { server_url: "http://pier.test", runner_name: "mac", runner_token: "runner-token" };
const self = (online: boolean) => ({
  runner: { version: `0.1.0+${A.slice(0, 12)}`, build_sha: A, online, connected_at: "2026-12-07T09:00:00.000Z" },
});

describe("pier --version outside a Run", () => {
  it("names this machine's daemon as its runner last reported to the server, by the runner token", async () => {
    const server = answering({ "/api/version": { product: "pier", api_majors: [1], capabilities: [], version: "v1.2.0", commit: A }, "/api/runner": self(false) });

    const report = await versionReport({ env: { PIER_URL: "http://pier.test", PIER_TOKEN: "t", PIER_HOME: home(runner) }, cli: packaged(A), fetch: server.fetch });

    expect(formatVersionReport(report)).toContain("daemon  0.1.0+aaaaaaaaaaaa, as it reported when it last connected at 2026-12-07T09:00:00.000Z\n");
    expect(server.asked.find((each) => each.url === "http://pier.test/api/runner")?.authorization).toBe("Bearer runner-token");
  });

  it("says nothing more of a daemon that is connected now", async () => {
    const server = answering({ "/api/version": { product: "pier", api_majors: [1], capabilities: [] }, "/api/runner": self(true) });

    const report = await versionReport({ env: { PIER_HOME: home(runner) }, cli: packaged(A), fetch: server.fetch });

    expect(formatVersionReport(report)).toBe(`CLI     0.1.0+aaaaaaaaaaaa
daemon  0.1.0+aaaaaaaaaaaa
server  version not given`);
  });

  it("asks the server this machine's runner belongs to when PIER_URL is not set, under the path the instance is served at", async () => {
    const asked: string[] = [];
    const fetchFn = (async (input: URL) => {
      asked.push(new URL(input).href);
      const body = new URL(input).pathname === "/pier/api/runner" ? self(true) : { product: "pier", api_majors: [1], capabilities: [], version: "v1.2.0", commit: A };
      return new Response(JSON.stringify(body), { status: 200 });
    }) as typeof fetch;

    const report = await versionReport({ env: { PIER_HOME: home({ ...runner, server_url: "https://host/pier/" }) }, cli: packaged(A), fetch: fetchFn });

    expect(asked.toSorted()).toEqual(["https://host/pier/api/runner", "https://host/pier/api/version"]);
    expect(report.server?.commit).toBe(A);
    expect(report.daemon?.source).toBe("server");
  });

  it("still names this command when no daemon is set up here and the server cannot be reached, without a token", async () => {
    const report = await versionReport({ env: { PIER_HOME: home() }, cli: packaged(A), fetch: answering({}).fetch });

    expect(report).toEqual({ cli: packaged(A), daemon: null, server: null, notes: [] });
    expect(formatVersionReport(report)).toBe("CLI     0.1.0+aaaaaaaaaaaa\ndaemon  unknown\nserver  unknown");
  });
});
