import type { Runtime } from "@botiverse/oar/browser";
import { scriptedRuntime } from "@botiverse/oar/testing";
import { describe, expect, it } from "vitest";

import { claudeLoggedIn, saysWhetherClaudeIsLoggedIn } from "./claudeLogin.ts";
import { oarDriver } from "./oarAdapter.ts";
import type { Exec, Finished } from "./runtimeAccounts.ts";

const CLAUDE = "/opt/example/bin/claude";

/** `claude auth status --json` as Claude Code 2.1.353 answers it. */
const said = (code: number | null, stdout: string, more: Partial<Finished> = {}): Finished => ({
  code,
  stdout,
  stderr: "",
  timedOut: false,
  missing: false,
  ...more,
});
const LOGGED_IN = said(0, JSON.stringify({ loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty", email: "ada@example.com" }));
const API_KEY = said(0, JSON.stringify({ loggedIn: true, authMethod: "api_key", apiProvider: "firstParty", apiKeySource: "ANTHROPIC_API_KEY" }));
const BEDROCK = said(0, JSON.stringify({ loggedIn: true, authMethod: "third_party", apiProvider: "bedrock" }));
const LOGGED_OUT = said(1, JSON.stringify({ loggedIn: false, authMethod: "none", apiProvider: "firstParty" }));
const TOO_OLD = said(1, "", { stderr: "error: unknown command 'auth'" });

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
    expect(await claudeLoggedIn(CLAUDE, execSaying(said(null, "", { timedOut: true })))).toBeUndefined();
    expect(await claudeLoggedIn(CLAUDE, execSaying(said(null, "", { missing: true })))).toBeUndefined();
    expect(await claudeLoggedIn(CLAUDE, execSaying(said(1, "null")))).toBeUndefined();
    expect(await claudeLoggedIn(CLAUDE, execSaying(said(0, JSON.stringify({ loggedIn: "yes" }))))).toBeUndefined();
    // Another exit says something went wrong, whatever it printed.
    expect(await claudeLoggedIn(CLAUDE, execSaying(said(2, JSON.stringify({ loggedIn: false }))))).toBeUndefined();
  });

  it("reports a Claude that is logged in nowhere as unavailable, without listing its models", async () => {
    const { runtime, listings } = claudeListing();
    expect(await oarDriver(saysWhetherClaudeIsLoggedIn(runtime, execSaying(LOGGED_OUT))).listModels?.(process.cwd())).toEqual({
      status: "unavailable",
      reason: "It is not logged in on this machine.",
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
