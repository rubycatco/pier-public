import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { IsolatedSession } from "../runtime/runtimeSession.ts";
import { createConsultSessions, type ConsultSession, type ConsultSessions } from "./consultSessions.ts";

/** A session that answers anything, with `context` tokens after each turn. */
function fakeSession(context = 1_000): IsolatedSession & { disposed: boolean; context: number } {
  const fake = {
    disposed: false,
    context,
    turn: async () => ({ ok: true as const, output: "ok", usage: null, usageByModel: [] }),
    contextTokens: () => fake.context,
    usable: () => !fake.disposed,
    dispose: async () => {
      fake.disposed = true;
    },
  };
  return fake;
}

const A = "00000000-0000-4000-8000-00000000000a";
const B = "00000000-0000-4000-8000-00000000000b";
const C = "00000000-0000-4000-8000-00000000000c";

describe("advisor sessions kept between consult calls", () => {
  let pierHome: string;
  let ended: string[];
  let sessions: ConsultSessions;

  beforeEach(async () => {
    pierHome = await mkdtemp(join(tmpdir(), "pier-consult-"));
    ended = [];
    sessions = createConsultSessions({
      pierHome,
      warmMs: 600_000,
      maxWarm: 2,
      maxContextTokens: 100_000,
      endProcesses: async (id) => {
        ended.push(id);
      },
    });
  });

  afterEach(async () => {
    vi.useRealTimers();
    await sessions.close();
    await rm(pierHome, { recursive: true, force: true });
  });

  /** Takes a session for `key`, opens it if new, and keeps it as having answered `answer`. */
  async function answer(key: string, continueFrom: string | null, answerId: string, session = fakeSession()) {
    const taken = await sessions.take(key, continueFrom, undefined);
    if (taken.kind === "new") taken.session.session = session;
    await sessions.keep(taken.session, answerId, undefined);
    return taken;
  }

  it("continues the session whose last answer the server names, and opens a new one for --new", async () => {
    const first = await answer("k", null, A);
    expect(first.kind).toBe("new");
    expect(first.session.turns).toBe(1);
    const directory = first.session.directory;
    expect((await stat(directory)).isDirectory()).toBe(true);

    const second = await answer("k", A, B);
    expect(second).toMatchObject({ kind: "continue" });
    expect(second.session).toBe(first.session);
    expect(second.session.turns).toBe(2);

    // --new: the open session is closed, its processes ended and its directory removed.
    const fresh = await sessions.take("k", null, undefined);
    expect(fresh).toMatchObject({ kind: "new" });
    expect(fresh).not.toHaveProperty("note");
    expect(first.session.session).toMatchObject({ disposed: true });
    expect(ended).toEqual([first.session.id]);
    await expect(stat(directory)).rejects.toThrow();
  });

  it("A, then B with --new, then C continues B's session, never A's", async () => {
    const a = await answer("k", null, A);
    const b = await answer("k", null, B);
    expect(b.kind).toBe("new");
    expect(b.session).not.toBe(a.session);
    const c = await sessions.take("k", B, undefined);
    expect(c).toMatchObject({ kind: "continue" });
    expect(c.session).toBe(b.session);
    expect(a.session.session).toMatchObject({ disposed: true });
  });

  it("opens a new session, saying why, when the answer named is not the open session's last", async () => {
    await answer("k", null, A);
    const taken = await sessions.take("k", C, undefined);
    expect(taken).toMatchObject({ kind: "new", note: expect.stringContaining("not the one to continue from") });
  });

  it("does not continue a session that can no longer answer, or one opened under another sign-in", async () => {
    const broken = fakeSession();
    await answer("k", null, A, broken);
    broken.disposed = true;
    expect(await sessions.take("k", A, undefined)).toMatchObject({ kind: "new", note: expect.stringContaining("can no longer answer") });

    const taken = await sessions.take("g", null, 1);
    taken.session.session = fakeSession();
    taken.session.generation = 1;
    await sessions.keep(taken.session, A, 1);
    expect(await sessions.take("g", A, 2)).toMatchObject({ kind: "new", note: expect.stringContaining("sign-in changed") });
  });

  it("closes a session whose context passed the limit after its answer, and says so next time", async () => {
    await answer("k", null, A, fakeSession(150_000));
    expect(await sessions.take("k", A, undefined)).toMatchObject({ kind: "new", note: expect.stringContaining("150000 tokens") });
  });

  it("opens another session while the open one is answering, and keeps the one that answered last", async () => {
    const first = await answer("k", null, A);
    const busy = await sessions.take("k", A, undefined);
    expect(busy.session).toBe(first.session);
    const meanwhile = await sessions.take("k", A, undefined);
    expect(meanwhile).toMatchObject({ kind: "new", note: expect.stringContaining("answering another question") });
    meanwhile.session.session = fakeSession();
    await sessions.keep(meanwhile.session, C, undefined);
    await sessions.keep(busy.session, B, undefined);
    // B answered last: its session is kept, and the other, idle, is closed.
    expect(await sessions.take("k", B, undefined)).toMatchObject({ kind: "continue", session: first.session });
    expect(meanwhile.session.session).toMatchObject({ disposed: true });
  });

  it("closes a session idle for the warm time", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const first = await answer("k", null, A);
    await vi.advanceTimersByTimeAsync(600_001);
    expect(first.session.session).toMatchObject({ disposed: true });
    expect(await sessions.take("k", A, undefined)).toMatchObject({ kind: "new", note: expect.stringContaining("idle for 10 minutes") });
  });

  it("keeps at most maxWarm sessions waiting, closing the one unused longest", async () => {
    const one = await answer("one", null, A);
    const two = await answer("two", null, B);
    const three = await answer("three", null, C);
    expect(one.session.session).toMatchObject({ disposed: true });
    expect(two.session.session).toMatchObject({ disposed: false });
    expect(three.session.session).toMatchObject({ disposed: false });
    expect(sessions.count()).toBe(2);
  });

  it("closes every session when the daemon closes, and keeps none after", async () => {
    const kept = await answer("k", null, A);
    const opening: ConsultSession = (await sessions.take("other", null, undefined)).session;
    await sessions.close();
    expect(kept.session.session).toMatchObject({ disposed: true });
    expect(ended.toSorted()).toEqual([kept.session.id, opening.id].toSorted());
    expect(sessions.count()).toBe(0);
  });
});
