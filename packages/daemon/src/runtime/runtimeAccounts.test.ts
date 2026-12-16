import { setTimeout as sleep } from "node:timers/promises";

import { describe, expect, it } from "vitest";

import type { RuntimeAccountRequestFrame, RuntimeAccountResultFrame, RuntimeUsageDto } from "@pier/shared/protocol";

import { LoginGate } from "./loginGate.ts";
import { accountsOf, createRuntimeAccounts, signedInAs, signInChecks, type Exec, type Finished } from "./runtimeAccounts.ts";

/** magpie's own words, as `magpie accounts claude --json` printed them on a Mac (0.1.6462), with neutral names. */
const LISTED = JSON.stringify([
  { agent: "claude", user: "ada@example.com · Keel", plan: "team", active: false, on: true, windows: [] },
  { agent: "claude", user: "bob@example.com", plan: "ultra", active: true, on: true, windows: [{ name: "7 days", used: 27 }] },
  { agent: "claude", user: "cy@example.com", plan: "max", active: false, lapsed: "sign in again", alias: "Spare" },
]);
const STATUS = (email: string, orgName?: string) => JSON.stringify({ loggedIn: true, authMethod: "claude.ai", email, ...(orgName === undefined ? {} : { orgName }) });
const ok = (stdout = ""): Finished => ({ code: 0, stdout, stderr: "", timedOut: false, missing: false });

/** `magpie accounts codex --json` on a Mac (0.1.6462): the same rows, of the other agent. */
const CODEX_LISTED = JSON.stringify([
  { agent: "codex", user: "ada@example.com", plan: "pro", active: true, on: true, windows: [{ name: "7 days", used: 100, remaining: 0 }], balance: "12.50 credits" },
  { agent: "codex", user: "bob@example.com", plan: "plus", active: false, on: true, windows: [] },
]);
const usageOf = (account?: string): RuntimeUsageDto => ({ status: "available", ...(account === undefined ? {} : { account }), rate_limited: false, windows: [] });

function machine(
  answers: { switch?: Finished; status?: Finished; list?: Finished; usage?: RuntimeUsageDto; settled?: (runtime: string) => Promise<void> } = {},
  runtime = "claude",
) {
  const ran: string[] = [];
  const exec: Exec = async (file, args) => {
    ran.push([file, ...args].join(" "));
    if (args[0] === "accounts" && args[1] === "switch") return answers.switch ?? ok(`✓ ${runtime} is now signed in`);
    if (args[0] === "auth") return answers.status ?? ok(STATUS("ada@example.com", "Keel"));
    return answers.list ?? ok(args[1] === "codex" ? CODEX_LISTED : LISTED);
  };
  const gates = new Map([
    ["claude", new LoginGate()],
    ["codex", new LoginGate()],
  ]);
  const checks = signInChecks(async (kind) => {
    ran.push(`${kind} usage read`);
    return answers.usage ?? usageOf("bob@example.com");
  });
  const accounts = createRuntimeAccounts({ gates, checks, exec, ...(answers.settled === undefined ? {} : { settled: answers.settled }) });
  const ask = async (switchTo?: string): Promise<RuntimeAccountResultFrame> => {
    const sent: RuntimeAccountResultFrame[] = [];
    const frame: RuntimeAccountRequestFrame = { type: "runtime:account_request", request_id: "r-1", runtime, ...(switchTo === undefined ? {} : { switch_to: switchTo }) };
    await accounts.answer(frame, (result) => sent.push(result));
    expect(sent).toHaveLength(1);
    return sent[0] as RuntimeAccountResultFrame;
  };
  return { ran, gate: gates.get(runtime) as LoginGate, gates, accounts, ask };
}

describe("magpie's accounts (T-649)", () => {
  it("reads magpie's rows: the organization after the email, a lapsed sign-in, a name of the owner's", () => {
    expect(accountsOf(LISTED)).toEqual([
      { id: "ada@example.com · Keel", email: "ada@example.com", organization: "Keel", plan: "team", active: false },
      { id: "bob@example.com", email: "bob@example.com", plan: "ultra", active: true, windows: [{ name: "7 days", used: 27 }] },
      { id: "cy@example.com", email: "cy@example.com", plan: "max", alias: "Spare", active: false, lapsed: true },
    ]);
    expect(accountsOf("not json")).toBeUndefined();
    expect(accountsOf(JSON.stringify([{ agent: "codex", user: "x@example.com" }]))).toEqual([]);
    expect(accountsOf(CODEX_LISTED, "codex")).toEqual([
      { id: "ada@example.com", email: "ada@example.com", plan: "pro", active: true, windows: [{ name: "7 days", used: 100, remaining: 0 }], balance: "12.50 credits" },
      { id: "bob@example.com", email: "bob@example.com", plan: "plus", active: false },
    ]);
    expect(accountsOf(LISTED, "codex")).toEqual([]);
    expect(signedInAs(STATUS("ada@example.com", "Keel"))).toEqual({ email: "ada@example.com", organization: "Keel" });
    expect(signedInAs(JSON.stringify({ loggedIn: false }))).toEqual({});
    expect(signedInAs("")).toBeUndefined();
  });

  it("reads what magpie last read of each account's usage, leaving out a window it wrote oddly (T-828)", () => {
    const rows = JSON.stringify([
      {
        agent: "claude",
        user: "dee@example.com · Keel",
        active: false,
        windows: [
          { name: "5 hours", used: 0, remaining: 100 },
          { name: "7 days", used: 60, remaining: 40, resetsAt: "2026-12-15T15:00:00-08:00" },
          { name: "Usage credits", used: 65.7408, remaining: 34.2592, unit: "USD" },
          { name: "Odd", used: "a lot" },
          { name: "", used: 3 },
          { name: "Bad time", used: 5, resetsAt: "soon" },
          "nonsense",
        ],
        asOf: "2026-12-15T00:18:45.667081-08:00",
        readAt: "2026-12-14T01:08:18.358264-08:00",
      },
      { agent: "claude", user: "eve@example.com", active: true, windows: "none", readAt: "yesterday", balance: "  " },
    ]);
    expect(accountsOf(rows)).toEqual([
      {
        id: "dee@example.com · Keel",
        email: "dee@example.com",
        organization: "Keel",
        active: false,
        windows: [
          { name: "5 hours", used: 0, remaining: 100 },
          { name: "7 days", used: 60, remaining: 40, resets_at: "2026-12-15T23:00:00.000Z" },
          { name: "Usage credits", used: 65.7408, remaining: 34.2592, unit: "USD" },
          { name: "Bad time", used: 5 },
        ],
        read_at: "2026-12-14T09:08:18.358Z",
      },
      { id: "eve@example.com", email: "eve@example.com", active: true },
    ]);
  });

  it("lists them, and says so when magpie is missing or fails", async () => {
    expect(await machine().ask()).toMatchObject({ outcome: "listed", accounts: [{ id: "ada@example.com · Keel" }, { active: true }, { lapsed: true }] });
    expect(await machine({ list: { ...ok(), code: null, missing: true } }).ask()).toMatchObject({ outcome: "unavailable", reason: expect.stringContaining("not installed") });
    expect(await machine({ list: { ...ok(), code: 1, stderr: "boom\n" } }).ask()).toMatchObject({ outcome: "unavailable", reason: expect.stringContaining("boom") });
  });

  it("switches, checks the new sign-in with a new process, and moves the generation on before it answers", async () => {
    const { ask, ran, gate } = machine();
    expect(await ask("ada@example.com · Keel")).toMatchObject({
      outcome: "switched",
      from: "bob@example.com",
      accounts: [{ id: "ada@example.com · Keel", active: true }, { id: "bob@example.com", active: false }, { active: false }],
    });
    expect(ran).toEqual(["magpie accounts claude --json", "magpie accounts switch claude ada@example.com · Keel", "claude auth status --json"]);
    expect(gate.generation()).toBe(1);
  });

  it("does nothing for the account in use, one it does not keep, or one whose sign-in lapsed", async () => {
    for (const [wanted, outcome] of [["bob@example.com", "same"], ["dee@example.com", "unknown_account"], ["cy@example.com", "lapsed"]] as const) {
      const { ask, ran, gate } = machine();
      expect((await ask(wanted)).outcome).toBe(outcome);
      expect(ran).toEqual(["magpie accounts claude --json"]);
      expect(gate.generation()).toBe(0);
    }
  });

  it("changes nothing when magpie refuses, as with a locked keychain", async () => {
    const { ask, gate } = machine({ switch: { ...ok(), code: 1, stderr: "magpie: save Claude Code credentials: macOS's keychain prompt got no answer in time (signal: killed)\n" } });
    expect(await ask("ada@example.com · Keel")).toMatchObject({ outcome: "failed", reason: expect.stringContaining("keychain prompt got no answer") });
    expect(gate.generation()).toBe(0);
  });

  it("answers unknown, and still moves the generation on, when the switch may have been made but cannot be checked", async () => {
    const slow = machine({ switch: { ...ok(), code: null, timedOut: true } });
    expect((await slow.ask("ada@example.com · Keel")).outcome).toBe("unknown");
    expect(slow.gate.generation()).toBe(1);

    const silent = machine({ status: { ...ok(), code: null, timedOut: true } });
    expect((await silent.ask("ada@example.com · Keel")).outcome).toBe("unknown");
    expect(silent.gate.generation()).toBe(1);

    // Another organization of the same email is another account.
    const elsewhere = machine({ status: ok(STATUS("ada@example.com", "Other")) });
    expect(await elsewhere.ask("ada@example.com · Keel")).toMatchObject({ outcome: "unknown", reason: expect.stringContaining("ada@example.com · Other") });
  });

  it("refuses runtimes Pier does not switch, and runs nothing for them", async () => {
    for (const runtime of ["pi", "antigravity", "constructor"]) {
      const { ask, ran, accounts } = machine({}, runtime);
      expect(await ask("bob@example.com")).toMatchObject({ outcome: "unsupported", reason: expect.stringContaining("claude, codex") });
      expect(ran).toEqual([]);
      expect(accounts.gateOf(runtime)).toBeUndefined();
    }
  });
});

describe("Codex's accounts, by the same steps (T-749)", () => {
  it("lists magpie's Codex accounts", async () => {
    const { ask, ran } = machine({}, "codex");
    expect(await ask()).toMatchObject({ outcome: "listed", accounts: [{ id: "ada@example.com", active: true }, { id: "bob@example.com", active: false }] });
    expect(ran).toEqual(["magpie accounts codex --json"]);
  });

  it("switches, then checks with a usage read begun after the switch, and moves only Codex's generation on", async () => {
    const { ask, ran, gates } = machine({}, "codex");
    expect(await ask("bob@example.com")).toMatchObject({
      outcome: "switched",
      from: "ada@example.com",
      accounts: [{ id: "ada@example.com", active: false }, { id: "bob@example.com", active: true }],
    });
    expect(ran).toEqual(["magpie accounts codex --json", "magpie accounts switch codex bob@example.com", "codex usage read"]);
    expect(gates.get("codex")?.generation()).toBe(1);
    expect(gates.get("claude")?.generation()).toBe(0);
  });

  it("does nothing for the account in use or one magpie does not keep", async () => {
    for (const [wanted, outcome] of [["ada@example.com", "same"], ["dee@example.com", "unknown_account"]] as const) {
      const { ask, ran, gate } = machine({}, "codex");
      expect((await ask(wanted)).outcome).toBe(outcome);
      expect(ran).toEqual(["magpie accounts codex --json"]);
      expect(gate.generation()).toBe(0);
    }
  });

  it("changes nothing when magpie refuses", async () => {
    const { ask, ran, gate } = machine({ switch: { ...ok(), code: 1, stderr: "magpie: no such account\n" } }, "codex");
    expect(await ask("bob@example.com")).toMatchObject({ outcome: "failed", reason: expect.stringContaining("no such account") });
    expect(ran).not.toContain("codex usage read");
    expect(gate.generation()).toBe(0);
  });

  it("answers unknown when Codex does not name the account asked for, having moved the generation on", async () => {
    const cases: readonly (readonly [RuntimeUsageDto, string])[] = [
      [{ status: "unavailable", reason: "It did not report its usage in time." }, "did not say which account"],
      [usageOf(), "did not say which account"],
      [usageOf("ada@example.com"), "says it is signed in to ada@example.com"],
      [{ status: "reauth_required", reason: "Sign in again." }, "signed in to no account"],
    ];
    for (const [usage, reason] of cases) {
      const { ask, gate } = machine({ usage }, "codex");
      expect(await ask("bob@example.com")).toMatchObject({ outcome: "unknown", reason: expect.stringContaining(reason) });
      expect(gate.generation()).toBe(1);
    }
  });

  it("answers unknown when two accounts share the email Codex names: it cannot say which it is on", async () => {
    const list = ok(
      JSON.stringify([
        { agent: "codex", user: "ada@example.com", active: true },
        { agent: "codex", user: "bob@example.com · Keel", active: false },
        { agent: "codex", user: "bob@example.com · Other", active: false },
      ]),
    );
    const { ask } = machine({ list }, "codex");
    expect(await ask("bob@example.com · Keel")).toMatchObject({ outcome: "unknown", reason: expect.stringContaining("more than one account") });
  });

  it("waits for a limit reset being spent, and says it is switching from when it was asked until it has answered", async () => {
    let spent: (() => void) | undefined;
    const settled = (): Promise<void> => new Promise<void>((resolve) => (spent = resolve));
    const { ask, ran, accounts } = machine({ settled }, "codex");
    expect(accounts.switching("codex")).toBe(false);
    const asking = ask("bob@example.com");
    await sleep(5);
    expect(accounts.switching("codex")).toBe(true);
    expect(accounts.switching("claude")).toBe(false);
    expect(ran).toEqual([]);
    spent?.();
    expect((await asking).outcome).toBe("switched");
    expect(accounts.switching("codex")).toBe(false);
  });
});

describe("the login gate", () => {
  it("lets a switch begin only once the sessions being opened have opened, and opens none until it is over", async () => {
    const gate = new LoginGate();
    let opened!: () => void;
    const opening = gate.open(() => new Promise<string>((resolve) => (opened = () => resolve("one"))));
    const order: string[] = [];
    const switching = gate.switch(async (moved) => {
      order.push("switch");
      moved();
    });
    await sleep(5);
    expect(order).toEqual([]);
    opened();
    expect(await opening).toEqual({ value: "one", generation: 0 });
    await switching;
    expect(order).toEqual(["switch"]);
    expect(await gate.open(async () => "two")).toEqual({ value: "two", generation: 1 });
  });

  it("runs switches one at a time", async () => {
    const gate = new LoginGate();
    const order: string[] = [];
    let first!: () => void;
    const one = gate.switch(() => new Promise<void>((resolve) => (first = () => (order.push("one"), resolve()))));
    const two = gate.switch(async () => {
      order.push("two");
    });
    await sleep(5);
    expect(order).toEqual([]);
    first();
    await Promise.all([one, two]);
    expect(order).toEqual(["one", "two"]);
  });
});
