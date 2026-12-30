import type { Runtime } from "@botiverse/oar/browser";
import { scriptedRuntime } from "@botiverse/oar/testing";
import { describe, expect, it } from "vitest";

import { claudeLoggedIn, claudeSignedIn, saysWhetherClaudeIsLoggedIn, type Exec, type Finished } from "./claudeLogin.ts";
import { oarDriver } from "./oarAdapter.ts";

const CLAUDE = "/opt/example/bin/claude";

/** `claude auth status --json` as Claude Code 2.1.353 answers it. */
const said = (code: number | null, stdout: string): Finished => ({ code, stdout });
const LOGGED_IN = said(0, JSON.stringify({ loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty", email: "ada@example.com" }));
const API_KEY = said(0, JSON.stringify({ loggedIn: true, authMethod: "api_key", apiProvider: "firstParty", apiKeySource: "ANTHROPIC_API_KEY" }));
const BEDROCK = said(0, JSON.stringify({ loggedIn: true, authMethod: "third_party", apiProvider: "bedrock" }));
const LOGGED_OUT = said(1, JSON.stringify({ loggedIn: false, authMethod: "none", apiProvider: "firstParty" }));
const TOO_OLD = said(1, "");
/** It took too long, or is not installed. */
const NO_ANSWER = said(null, "");

/** An `Exec` that answers `answer` and records what it was asked. */
function execSaying(answer: Finished): Exec & { readonly asked: (readonly string[])[] } {
  const asked: (readonly string[])[] = [];
  const exec = async (file: string, args: readonly string[]) => {
    asked.push([file, ...args]);
    return answer;
  };
  return Object.assign(exec, { asked });
}

/** A Claude installed at `CLAUDE` whose model list is one model, counting how often it is asked. */
function claudeListing(): { readonly runtime: Runtime; readonly listings: () => number } {
  let listings = 0;
  const runtime: Runtime = {
    ...scriptedRuntime({ id: "claude", turn: () => {} }),
    installation: async () => ({ kind: "available", via: "executable", command: CLAUDE, version: "2.1.353" }),
    listModels: async () => {
      listings += 1;
      return { kind: "ok", models: [{ id: "opus", default: true }] };
    },
  };
  return { runtime, listings: () => listings };
}

describe("whether Claude Code is logged in (T-1454)", () => {
  it("takes a claude.ai login, an API key and a cloud provider as logged in, and says nothing of what it cannot read", async () => {
    expect(await claudeLoggedIn(CLAUDE, execSaying(LOGGED_IN))).toBe(true);
    expect(await claudeLoggedIn(CLAUDE, execSaying(API_KEY))).toBe(true);
    expect(await claudeLoggedIn(CLAUDE, execSaying(BEDROCK))).toBe(true);
    const out = execSaying(LOGGED_OUT);
    expect(await claudeLoggedIn(CLAUDE, out)).toBe(false);
    expect(out.asked).toEqual([[CLAUDE, "auth", "status", "--json"]]);

    expect(await claudeLoggedIn(CLAUDE, execSaying(TOO_OLD))).toBeUndefined();
    expect(await claudeLoggedIn(CLAUDE, execSaying(NO_ANSWER))).toBeUndefined();
    expect(await claudeLoggedIn(CLAUDE, execSaying(said(1, "null")))).toBeUndefined();
    expect(await claudeLoggedIn(CLAUDE, execSaying(said(0, JSON.stringify({ loggedIn: "yes" }))))).toBeUndefined();
    // Another exit says something went wrong, whatever it printed.
    expect(await claudeLoggedIn(CLAUDE, execSaying(said(2, JSON.stringify({ loggedIn: false }))))).toBeUndefined();
  });

  it("reports a Claude that is logged in nowhere as unavailable, without listing its models", async () => {
    const { runtime, listings } = claudeListing();
    expect(await oarDriver(saysWhetherClaudeIsLoggedIn(runtime, execSaying(LOGGED_OUT))).listModels?.(process.cwd())).toEqual({
      status: "unavailable",
      reason: "It is not logged in on this computer.",
      signed_out: true,
    });
    expect(listings()).toBe(0);
  });

  it("lists the models of a Claude that is logged in, or that does not say", async () => {
    for (const answer of [LOGGED_IN, API_KEY, TOO_OLD]) {
      const { runtime, listings } = claudeListing();
      // oxlint-disable-next-line no-await-in-loop -- Three cases, one after the other.
      const catalog = await oarDriver(saysWhetherClaudeIsLoggedIn(runtime, execSaying(answer))).listModels?.(process.cwd());
      expect(catalog).toMatchObject({ status: "ok", models: [{ id: "opus", default: true }] });
      expect(listings()).toBe(1);
    }
  });

  it("asks nothing of a Claude that does not run as its own program", async () => {
    const { runtime, listings } = claudeListing();
    const bundled: Runtime = { ...runtime, installation: async () => ({ kind: "available", via: "bundled" }) };
    const exec = execSaying(LOGGED_OUT);
    expect(await oarDriver(saysWhetherClaudeIsLoggedIn(bundled, exec)).listModels?.(process.cwd())).toMatchObject({ status: "ok" });
    expect(exec.asked).toEqual([]);
    expect(listings()).toBe(1);
  });
});

const status = (more: Record<string, unknown>): Finished =>
  said(0, JSON.stringify({ loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty", email: "ada@example.com", orgId: "org-1", orgName: "Example", subscriptionType: "team", ...more }));
const askedWho = (answer: Finished) => claudeSignedIn(claudeListing().runtime, { cwd: "/work", env: { CLAUDE_CONFIG_DIR: "/accounts/team-1" } }, execSaying(answer));
const whoIn = async (more: Record<string, unknown>) => ((await askedWho(status(more))) as { who?: string }).who;

describe("whose sign-in Claude Code would use (T-2321)", () => {
  it("names the account by who it is, not by what it is called, and asks where the session would run", async () => {
    const places: unknown[] = [];
    const exec: Exec = async (_file, _args, _timeoutMs, place) => (places.push(place), status({}));
    const ada = await claudeSignedIn(claudeListing().runtime, { cwd: "/work", env: { CLAUDE_CONFIG_DIR: "/accounts/team-1" } }, exec);
    expect(places).toEqual([{ cwd: "/work", env: { CLAUDE_CONFIG_DIR: "/accounts/team-1" } }]);
    expect(ada).toEqual({ ok: true, who: expect.stringMatching(/^[0-9a-f]{32}$/), email: "ada@example.com", organization: "Example", plan: "team" });

    const first = await whoIn({});
    expect(await whoIn({ orgName: "Renamed", subscriptionType: "max", email: "Ada@example.com" })).toBe(first);
    expect(await whoIn({ email: "bob@example.com" })).not.toBe(first);
    // The same person signed in to another organization is another account, with limits of its own.
    expect(await whoIn({ orgId: "org-2" })).not.toBe(first);
  });

  it("takes nothing but a claude.ai sign-in it was told of for an account", async () => {
    expect(await askedWho(LOGGED_OUT)).toMatchObject({ ok: false, problem: "signed_out" });
    // An API key in the environment, or one a helper prints, is used in place of the account signed in beneath it.
    for (const [authMethod, apiKeySource] of [["api_key", "ANTHROPIC_API_KEY"], ["api_key_helper", "apiKeyHelper"]]) {
      // oxlint-disable-next-line no-await-in-loop -- Two cases, one after the other.
      expect(await askedWho(status({ authMethod, apiKeySource, storedClaudeAiLogin: true }))).toEqual({
        ok: false,
        problem: "overridden",
        reason: `Claude Code would use ${apiKeySource} instead of the account signed in.`,
      });
    }
    expect(await askedWho(BEDROCK)).toMatchObject({ problem: "overridden", reason: "Claude Code would use bedrock instead of the account signed in." });
    for (const answer of [TOO_OLD, NO_ANSWER, status({ email: undefined })]) {
      // oxlint-disable-next-line no-await-in-loop -- Three cases, one after the other.
      expect(await askedWho(answer)).toMatchObject({ ok: false, problem: "unknown" });
    }
  });
});
