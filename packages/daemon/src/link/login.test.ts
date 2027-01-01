import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { login, readSavedRunner, savedRunnerPath } from "./login.ts";

const homes: string[] = [];
afterEach(async () => {
  await Promise.all(homes.splice(0).map((home) => rm(home, { recursive: true, force: true })));
});
const newHome = async () => {
  const home = await mkdtemp(join(tmpdir(), "pier-login-"));
  homes.push(home);
  return join(home, "nested");
};

const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

/** A server that approves the pairing on the `approveOn`-th claim, and records what it was asked. */
function fakeServer(approveOn: number) {
  const asked: { path: string; body: unknown }[] = [];
  let claims = 0;
  const fetch = (async (url: URL, init: RequestInit) => {
    const body: unknown = JSON.parse(String(init.body));
    asked.push({ path: url.pathname, body });
    if (url.pathname === "/pair/start") {
      return reply(201, { pairing_id: "p-1", secret: "s3cret", code: "ABCD-EFGH", expires_at: new Date().toISOString() });
    }
    claims += 1;
    return claims < approveOn ? reply(200, { status: "waiting" }) : reply(200, { status: "approved", runner_name: "air", runner_token: "pier_rnr_x" });
  }) as typeof globalThis.fetch;
  return { asked, fetch };
}

describe("pier daemon login", () => {
  it("shows the page to approve it on, asks until it is let in, and keeps the token for this user alone", async () => {
    const pierHome = await newHome();
    const server = fakeServer(3);
    const shown: string[] = [];

    const saved = await login({ serverUrl: "https://pier.example", pierHome, machine: "air.local", show: (line) => shown.push(line), pollMs: 1, fetch: server.fetch });

    expect(shown[0]).toContain("https://pier.example/#/pair/ABCD-EFGH");
    expect(server.asked).toEqual([
      { path: "/pair/start", body: { machine: "air.local" } },
      ...Array.from({ length: 3 }, () => ({ path: "/pair/claim", body: { pairing_id: "p-1", secret: "s3cret" } })),
    ]);
    expect(saved).toEqual({ server_url: "https://pier.example", runner_name: "air", runner_token: "pier_rnr_x" });
    expect(await readSavedRunner(pierHome)).toEqual(saved);
    expect((await stat(savedRunnerPath(pierHome))).mode & 0o777).toBe(0o600);
    expect((await stat(pierHome)).mode & 0o777).toBe(0o700);
  });

  it("says why the server refused, and keeps nothing", async () => {
    const pierHome = await newHome();
    const fetch = (async () =>
      new Response(JSON.stringify({ error: { code: "TOO_MANY_ATTEMPTS", message: "Too many computers are waiting to be added." } }), {
        status: 429,
      })) as typeof globalThis.fetch;

    await expect(login({ serverUrl: "https://pier.example", pierHome, machine: "m", show: () => {}, fetch })).rejects.toThrow(
      "Too many computers are waiting to be added.",
    );
    expect(await readSavedRunner(pierHome)).toBeUndefined();
  });
});
