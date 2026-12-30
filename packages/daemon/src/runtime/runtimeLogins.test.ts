import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as tick } from "node:timers/promises";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { RuntimeLoginFrame } from "@pier/shared/protocol";

import { FAKE_CODE, FAKE_LINK, fakeCodex, type FakeCodex } from "./fakeCodex.ts";
import { LoginGate } from "./loginGate.ts";
import { loadRuntimeDriver } from "./oarAdapter.ts";
import { createRuntimeLogins, withoutCode } from "./runtimeLogins.ts";
import type { SignInAnswer, SignInOptions } from "./runtimeSession.ts";

let pierHome: string;
beforeEach(async () => {
  pierHome = await mkdtemp(join(tmpdir(), "pier-logins-"));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await rm(pierHome, { recursive: true, force: true });
});

const markOf = () => readFile(join(pierHome, "runner", "login-codex.json"), "utf8").catch(() => undefined);
const CODE = { verificationUrl: FAKE_LINK, userCode: FAKE_CODE };

/** The module with a runtime the test answers for, unless it is given one. */
async function machine({ signIn, settled = async () => undefined, reported = [], runner = "this-runner" }: {
  signIn?: (options: SignInOptions) => Promise<SignInAnswer>;
  settled?: () => Promise<void>;
  reported?: string[];
  runner?: string;
} = {}) {
  const gate = new LoginGate();
  const sent: { frame: RuntimeLoginFrame; ended: boolean; generation: number; mark: boolean }[] = [];
  const asked: (SignInOptions & { answer: (answer: SignInAnswer) => void })[] = [];
  const order: string[] = [];
  const logins = await createRuntimeLogins({
    pierHome,
    runner,
    gateOf: (runtime) => (runtime === "codex" ? gate : undefined),
    signIn: async () =>
      signIn ??
      ((options) =>
        new Promise((resolve) => {
          asked.push({ ...options, answer: resolve });
          options.signal.addEventListener("abort", () => resolve({ outcome: "cancelled" }));
        })),
    settled,
    reported: (loginId) => reported.includes(loginId),
    send: (frame, ended) => {
      order.push(`sent ${frame.status}`);
      sent.push({ frame, ended, generation: gate.generation(), mark: existsSync(join(pierHome, "runner", "login-codex.json")) });
    },
    kept: async () => void order.push("kept"),
    onEnded: () => void order.push("dropped"),
  });
  gate.onMove(() => void order.push("told"));
  const request = (action: "start" | "cancel", login_id = "L1", runtime = "codex") => logins.request({ type: "runtime:login_request", login_id, runtime, action });
  const last = () => sent.at(-1)?.frame;
  return {
    logins,
    gate,
    sent,
    asked,
    order,
    request,
    last,
    /** Starts one and gives its code; settles once the server was told of it. */
    async waiting(login_id = "L1") {
      const count = sent.length;
      const before = asked.length;
      const done = request("start", login_id);
      await vi.waitFor(() => expect(asked.length).toBe(before + 1));
      const login = asked.at(-1)!;
      login.onCode(CODE);
      login.onNote("Allow it in your settings first.");
      await vi.waitFor(() => expect(sent.length).toBe(count + 1));
      return { ...login, done };
    },
  };
}

describe("signing a runtime in by a code (T-2265)", () => {
  it("gives out the link and the code in a frame that is not kept, only after a mark without them is on disk", async () => {
    const { waiting, sent, logins } = await machine();
    await waiting();
    expect(sent).toMatchObject([{ ended: false, mark: true, frame: { type: "runtime:login", login_id: "L1", runtime: "codex", status: "waiting", verification_url: FAKE_LINK, user_code: FAKE_CODE, note: "Allow it in your settings first." } }]);
    expect(sent[0]?.frame.expires_in_ms).toBeGreaterThan(14 * 60_000);
    expect(JSON.parse((await markOf()) ?? "")).toEqual({ runner: "this-runner", login_id: "L1" });
    expect(logins.underWay("codex")).toBe(true);
  });

  it("holds no session up while it waits, and moves the generation on, tells the Runs, then the server, once it is through", async () => {
    const { waiting, gate, logins, order, sent } = await machine();
    const login = await waiting();
    expect(await gate.open(async () => "opened")).toEqual({ value: "opened", generation: 0 });

    // A session being opened as the new sign-in is stored: it ends up taken for one of the generation before.
    let opened!: () => void;
    const opening = gate.open(() => new Promise<void>((resolve) => (opened = resolve)));
    order.length = 0;
    login.answer({ outcome: "signed_in", email: "bob@example.com", plan: "plus" });
    await tick();
    expect(order).toEqual([]);
    const after = gate.open(async () => undefined);
    opened();
    expect((await opening).generation).toBe(0);
    expect((await after).generation).toBe(1);
    await login.done;

    expect(order).toEqual(["told", "dropped", "sent signed_in", "kept"]);
    // The mark goes only after the report is kept.
    expect(sent.at(-1)).toMatchObject({ ended: true, mark: true, generation: 1, frame: { status: "signed_in", email: "bob@example.com", plan: "plus" } });
    expect(await markOf()).toBeUndefined();
    expect(logins.underWay("codex")).toBe(false);
  });

  it.each([
    ["a failure", { outcome: "failed", reason: `device auth ${FAKE_CODE} at ${FAKE_LINK} failed (wxyz12345)` }, { status: "failed", reason: "device auth [code] at [link] failed ([code])" }],
    ["a cancellation", { outcome: "cancelled" }, { status: "cancelled" }],
  ] as const)("moves the generation on after %s too, as the sign-in may have been stored, and keeps neither the link nor the code", async (_what, answer, said) => {
    const { waiting, gate, last, sent } = await machine();
    const login = await waiting();
    login.answer(answer);
    await login.done;
    expect(gate.generation()).toBe(1);
    expect(last()).toEqual({ type: "runtime:login", login_id: "L1", runtime: "codex", ...said });
    expect(sent.at(-1)?.ended).toBe(true);
    expect(await markOf()).toBeUndefined();
  });

  it("changes nothing when it fails before a code was given out", async () => {
    const { request, gate, last, order } = await machine({ signIn: async () => ({ outcome: "failed", reason: "It is not installed on this computer." }) });
    await request("start");
    expect(last()).toMatchObject({ status: "failed", reason: "It is not installed on this computer." });
    expect(gate.generation()).toBe(0);
    expect(order).toEqual(["sent failed"]);
  });

  it("gives the runtime up over a link that is not its vendor's, and shows it to nobody", async () => {
    for (const link of ["https://auth.openai.com.example.net/codex/device", "http://auth.openai.com/codex/device", "https://auth.openai.com@example.net/", "javascript:alert(1)"]) {
      const { request, asked, last, gate, sent } = await machine();
      const done = request("start");
      await vi.waitFor(() => expect(asked).toHaveLength(1));
      asked[0]?.onCode({ ...CODE, verificationUrl: link });
      await done;
      expect(sent).toHaveLength(1);
      expect(last()).toMatchObject({ status: "failed", reason: expect.stringContaining("not its vendor's") });
      expect(JSON.stringify(sent)).not.toContain("example.net");
      expect(gate.generation()).toBe(0);
    }
  });

  it("cancels the one named only, and says how it ended by the runtime's word, also when it had gone through", async () => {
    const { waiting, request, asked, last } = await machine();
    const login = await waiting();
    await request("cancel", "L0");
    expect(asked[0]?.signal.aborted).toBe(false);
    // Confirmed at the same moment: the runtime had it by then.
    login.answer({ outcome: "signed_in" });
    await request("cancel", "L1");
    await login.done;
    expect(last()).toMatchObject({ login_id: "L1", status: "signed_in" });
  });

  it("joins the one that waits, says it again to each connection, and lets the next begin once it is over", async () => {
    const { waiting, request, sent, logins, asked } = await machine();
    const login = await waiting("L1");
    await request("start", "L2");
    logins.welcomed();
    expect(asked).toHaveLength(1);
    expect(sent.map(({ frame }) => [frame.login_id, frame.status, frame.user_code])).toEqual(Array.from({ length: 3 }, () => ["L1", "waiting", FAKE_CODE]));
    login.answer({ outcome: "cancelled" });
    await login.done;
    logins.welcomed();
    expect(sent).toHaveLength(4);

    const next = await waiting("L3");
    expect(JSON.parse((await markOf()) ?? "")).toMatchObject({ login_id: "L3" });
    next.answer({ outcome: "signed_in" });
    await next.done;
  });

  it("waits for a limit reset being spent, and does not begin for a runtime it does not know", async () => {
    let spent!: () => void;
    const { request, asked } = await machine({ settled: () => new Promise((resolve) => (spent = resolve)) });
    const done = request("start");
    await vi.waitFor(() => expect(spent).toBeDefined());
    await tick();
    expect(asked).toHaveLength(0);
    spent();
    await vi.waitFor(() => expect(asked).toHaveLength(1));
    asked[0]?.answer({ outcome: "cancelled" });
    await done;

    const other = await machine();
    await other.request("start", "L2", "kimi");
    expect(other.last()).toMatchObject({ login_id: "L2", status: "failed", reason: expect.stringContaining("update it") });
  });

  it("is cancelled by a daemon that closes, which says so before it goes", async () => {
    const { waiting, logins, last } = await machine();
    await waiting();
    await logins.close();
    expect(last()).toMatchObject({ status: "cancelled", reason: "The daemon on this computer stopped while it waited." });
    expect(await markOf()).toBeUndefined();
  });

  it("takes the code out of a text however it is written", () => {
    expect(withoutCode("code wxyz 12345, WXYZ12345 or WXYZ-12345 at https://auth.openai.com/codex/device?x", CODE)).toBe("code [code], [code] or [code] at [link]?x");
    expect(withoutCode("nothing here", undefined)).toBe("nothing here");
  });
});

/** What an earlier daemon left: the mark of a sign-in it had given a code for. */
async function leave(mark: string): Promise<void> {
  await mkdir(join(pierHome, "runner"), { recursive: true });
  await writeFile(join(pierHome, "runner", "login-codex.json"), mark);
}

describe("a sign-in an earlier daemon left (T-2265)", () => {
  it("holds the gate until the Runs are taken over, tells them, and only then says that nobody knows how it ended", async () => {
    await leave(JSON.stringify({ runner: "this-runner", login_id: "L1" }));
    const { logins, gate, sent, order } = await machine();
    const opened = gate.open(async () => undefined);
    await tick();
    expect(gate.generation()).toBe(0);
    expect([logins.unsettled("codex"), logins.unsettled("claude"), logins.unsettled(undefined)]).toEqual([true, false, true]);

    await logins.tookOver();
    expect((await opened).generation).toBe(1);
    expect(logins.unsettled("codex")).toBe(false);
    expect(sent).toEqual([]);

    await logins.linked();
    expect(sent).toMatchObject([{ ended: true, frame: { login_id: "L1", status: "unknown" } }]);
    expect(order).toEqual(["told", "sent unknown", "kept"]);
    expect(await markOf()).toBeUndefined();
  });

  it("leaves the report of its end as it is when that was left too, and removes the mark", async () => {
    await leave(JSON.stringify({ runner: "this-runner", login_id: "L1" }));
    const { logins, sent, gate } = await machine({ reported: ["L1"] });
    await logins.tookOver();
    await logins.linked();
    expect(sent).toEqual([]);
    expect(gate.generation()).toBe(1);
    expect(await markOf()).toBeUndefined();
  });

  it("says nothing of one of another pairing, and moves the Runs on over a mark it cannot read", async () => {
    await leave(JSON.stringify({ runner: "another-runner", login_id: "L1" }));
    const other = await machine();
    await other.logins.tookOver();
    await other.logins.linked();
    expect([other.sent, other.gate.generation(), await markOf()]).toEqual([[], 0, undefined]);

    await leave("{");
    const torn = await machine();
    await torn.logins.tookOver();
    await torn.logins.linked();
    expect([torn.sent, torn.gate.generation(), await markOf()]).toEqual([[], 1, undefined]);
  });
});

/** The module with the library's Codex, asked to sign in. */
async function withCodex() {
  const driver = await loadRuntimeDriver("codex", "/nonexistent/pier");
  const on = await machine({ signIn: driver.signIn! });
  const done = on.request("start");
  return { ...on, done, untilCode: () => vi.waitFor(() => expect(on.last()?.status).toBe("waiting"), { timeout: 20_000 }) };
}

// Each starts Codex's process several times, which takes its time on a busy machine.
describe("Codex's own sign-in, through the library (T-2265)", { timeout: 30_000 }, () => {
  let codex: FakeCodex;
  beforeEach(async () => {
    codex = await fakeCodex("ada@example.com");
    for (const [name, value] of Object.entries(codex.env)) vi.stubEnv(name, value);
  });
  afterEach(() => codex.remove());

  it("signs in to the account that confirmed the code", async () => {
    const { done, untilCode, last } = await withCodex();
    await untilCode();
    expect(last()).toMatchObject({ verification_url: FAKE_LINK, user_code: FAKE_CODE, note: expect.stringContaining("security settings") });
    await codex.confirm({ email: "bob@example.com", report: "success" });
    await done;
    expect(last()).toMatchObject({ status: "signed_in", email: "bob@example.com", plan: "plus" });
    expect(await codex.account()).toBe("bob@example.com");
  });

  it.each([
    ["refused", "device auth failed with status 403 Forbidden"],
    ["expired", "device auth timed out after 15 minutes"],
  ])("passes on why it was %s, and leaves the account there was", async (_what, error) => {
    const { done, untilCode, last } = await withCodex();
    await untilCode();
    await codex.confirm({ report: { error } });
    await done;
    expect(last()).toMatchObject({ status: "failed", reason: error });
    expect(await codex.account()).toBe("ada@example.com");
  });

  it("moves the Runs on when Codex stored the new account and then said it failed", async () => {
    const { done, untilCode, last, gate } = await withCodex();
    await untilCode();
    await codex.confirm({ email: "bob@example.com", report: { error: "account changed before sign-in completed" } });
    await done;
    expect(last()?.status).toBe("failed");
    expect([await codex.account(), gate.generation()]).toEqual(["bob@example.com", 1]);
  });

  it("is cancelled with its process, and leaves the account there was", async () => {
    const { done, untilCode, last, request } = await withCodex();
    await untilCode();
    await request("cancel");
    await done;
    expect(last()?.status).toBe("cancelled");
    expect(await codex.running()).toEqual([]);
    expect(await codex.account()).toBe("ada@example.com");
  });

  it("says why when Codex gives no code, or is not there", async () => {
    await codex.refuses("ChatGPT login is disabled. Use API key login instead.");
    const refused = await withCodex();
    await refused.done;
    expect(refused.last()).toMatchObject({ status: "failed", reason: expect.stringContaining("ChatGPT login is disabled") });

    vi.stubEnv("PATH", pierHome);
    vi.stubEnv("HOME", pierHome);
    const missing = await withCodex();
    await missing.done;
    expect(missing.last()?.status).toBe("failed");
    expect(missing.gate.generation()).toBe(0);
    expect(await readdir(pierHome)).not.toContain("runner");
  });
});
