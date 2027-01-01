import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { execPlace } from "./execPlace.ts";
import { copySignIn, signInPath } from "./execSignIn.ts";
import { CALL_ID } from "./testing.ts";

const HOUR = 60 * 60_000;
let home: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "pier-exec-sign-in-"));
  vi.stubEnv("CODEX_HOME", join(home, "codex"));
  vi.stubEnv("GROK_AUTH_PATH", join(home, "grok.json"));
  await mkdir(join(home, "codex"));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

const jwt = (endsInMs: number): string => ["head", Buffer.from(JSON.stringify({ exp: Math.floor((Date.now() + endsInMs) / 1_000) })).toString("base64url"), "sig"].join(".");
/** Built here: gitleaks takes such a field with a literal for a real one. */
const made = (what: string): string => ["made", "up", what].join("-");
const codex = (endsInMs: number) => ({ OPENAI_API_KEY: made("api"), tokens: { id_token: made("id"), access_token: jwt(endsInMs), refresh_token: made("renews"), account_id: "ada" }, last_refresh: "2026-12-01T00:00:00Z" });
const grok = (endsInMs: number) => ({ "https://auth.example.com::ada": { key: made("session"), refresh_token: made("renews"), expires_at: new Date(Date.now() + endsInMs).toISOString() } });
const write = (kind: "codex" | "grok", signIn: unknown): Promise<void> => writeFile(kind === "codex" ? join(home, "codex", "auth.json") : join(home, "grok.json"), JSON.stringify(signIn));

const place = () => execPlace(home, CALL_ID);
const copy = (kind: "claude" | "codex" | "grok", renew: Parameters<typeof copySignIn>[2]["renew"] = async () => undefined): Promise<void> => copySignIn(kind, place(), { pierHome: home, forMs: HOUR, renew });
const copied = async (kind: "codex" | "grok"): Promise<string> => readFile(signInPath(kind, place())!, "utf8");

describe("the sign-in a called model gets", () => {
  it.each([
    ["codex", codex],
    ["grok", grok],
  ] as const)("is a copy of %s's without what renews it, and without a key", async (kind, signIn) => {
    await write(kind, signIn(2 * HOUR));
    await copy(kind);
    const text = await copied(kind);
    expect(text).not.toContain(made("renews"));
    expect(text).not.toContain(made("api"));
    expect(JSON.parse(text)).toMatchObject(kind === "codex" ? { tokens: { account_id: "ada", refresh_token: "" } } : { "https://auth.example.com::ada": { key: made("session") } });
    expect((await stat(signInPath(kind, place())!)).mode & 0o777).toBe(0o600);
  });

  it.each([
    ["codex", codex, {}],
    // Of itself Grok renews one in its last 5 minutes only.
    ["grok", grok, { GROK_AUTH_EARLY_INVALIDATION_SECS: "3600" }],
  ] as const)("is one that lasts as long as the call: %s is made to renew one that does not", async (kind, signIn, env) => {
    await write(kind, signIn(HOUR / 2));
    await expect(copy(kind)).rejects.toThrow(`before the call may, and ${kind} did not renew it when Pier had it try`);
    await expect(copied(kind)).rejects.toThrow();
    const renew = vi.fn(() => write(kind, signIn(2 * HOUR)));
    await copy(kind, renew);
    expect(renew).toHaveBeenCalledExactlyOnceWith(env);
    await copied(kind);
  });

  it("is no key, and nothing where nobody is signed in", async () => {
    await expect(copy("codex")).rejects.toThrow("codex is not signed in on this computer in a way Pier passes on");
    await write("codex", { OPENAI_API_KEY: made("api"), tokens: null });
    await expect(copy("codex")).rejects.toThrow("is not signed in");
    await write("grok", { "xai::api": { key: made("api") } });
    await expect(copy("grok")).rejects.toThrow("is not signed in");
  });

  it("is not copied for Claude Code, which reads its own from the keychain", async () => {
    await copy("claude");
    expect(signInPath("claude", place())).toBeUndefined();
  });
});
