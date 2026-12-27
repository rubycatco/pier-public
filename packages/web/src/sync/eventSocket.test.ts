import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  connectEvents,
  RESUME_COALESCE_MS,
  RESUME_PROBE_TIMEOUT_MS,
  retryDelayMs,
  type ChangeEvent,
  type Liveness,
  type SocketLike,
  type SocketListener,
} from "./eventSocket.ts";

class FakeSocket implements SocketLike {
  readonly sent: unknown[] = [];
  closedWith: number | undefined;
  throwOnSend = false;
  private readonly listener: SocketListener;

  constructor(listener: SocketListener) {
    this.listener = listener;
  }
  send(data: string): void {
    if (this.throwOnSend) throw new Error("socket is closed");
    this.sent.push(JSON.parse(data));
  }
  close(code?: number): void {
    this.closedWith = code;
  }
  opens(): void {
    this.listener.opened();
  }
  /** The server says something. */
  says(frame: unknown): void {
    this.listener.said(typeof frame === "string" ? frame : JSON.stringify(frame));
  }
  saysBytes(): void {
    this.listener.said(new ArrayBuffer(2));
  }
  /** The connection ends from the far side. */
  ends(code = 1006): void {
    this.listener.ended(code);
  }
}

function connected(silenceMs?: number) {
  const sockets: FakeSocket[] = [];
  const heard: (ChangeEvent | "ready" | "resumed" | "unauthenticated" | Liveness)[] = [];
  const events = connectEvents({
    url: "ws://pier.test/ws/web",
    token: "pier_usr_mine",
    onReady: () => heard.push("ready"),
    onResumed: () => heard.push("resumed"),
    onEvent: (event) => heard.push(event),
    onLiveness: (liveness) => heard.push(liveness),
    onUnauthenticated: () => heard.push("unauthenticated"),
    open: (_url, listener) => {
      const socket = new FakeSocket(listener);
      sockets.push(socket);
      return socket;
    },
    random: () => 1,
    ...(silenceMs === undefined ? {} : { silenceMs }),
  });
  const latest = (): FakeSocket => {
    const socket = sockets.at(-1);
    if (socket === undefined) throw new Error("No socket was opened");
    return socket;
  };
  return { events, sockets, heard, latest };
}

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

describe("a connection", () => {
  it("signs in with its first frame and is live once the server accepts the token", () => {
    const { heard, latest } = connected();

    expect(latest().sent).toEqual([]);
    latest().opens();
    expect(latest().sent).toEqual([{ type: "auth", token: "pier_usr_mine" }]);
    expect(heard).toEqual(["connecting"]);

    latest().says({ type: "ready", actor: { id: "a", handle: "tao", kind: "human" } });
    expect(heard).toEqual(["connecting", "live", "ready"]);
  });

  it("passes on what changed, and nothing it does not understand", () => {
    const { heard, latest } = connected();
    latest().says({ type: "ready" });
    heard.length = 0;

    latest().says({ type: "conv:updated", conversation_id: "c1" });
    latest().says({ type: "conv:receipts", conversation_id: "c2" });
    latest().says({ type: "channel:renamed", conversation_id: "c3" });
    latest().says({ type: "thread:deleted", conversation_id: "c4", thread_id: "t1", root_seq: 7, extra: true });
    latest().says({ type: "thread:deleted", conversation_id: "c4", thread_id: "t1" });
    latest().says({ type: "run:status" });
    latest().says({ type: "task:updated" });
    latest().says({ type: "doc:updated" });
    latest().says({ type: "doc:updated", doc_ref: "d-12" });
    latest().says({ type: "doc:updated", doc_ref: "T-12" });
    latest().says({ type: "doc:updated", doc_ref: 12 });
    latest().says({ type: "actors:updated" });
    latest().says({ type: "channels:updated" });
    latest().says({ type: "inbox:updated" });
    latest().says({ type: "trace:new" });
    latest().says({ type: "conv:updated" });
    latest().says({ type: "conv:receipts", conversation_id: 3 });
    latest().says({ type: "pong" });
    latest().says({ type: "toString" });
    latest().says({ type: "something:new", conversation_id: "c1" });
    latest().says("not json");
    latest().says("null");
    latest().saysBytes();

    expect(heard).toEqual([
      { type: "conv:updated", conversation_id: "c1" },
      { type: "conv:receipts", conversation_id: "c2" },
      { type: "channel:renamed", conversation_id: "c3" },
      // The one without `root_seq` is dropped.
      { type: "thread:deleted", conversation_id: "c4", thread_id: "t1", root_seq: 7 },
      { type: "run:status" },
      { type: "task:updated" },
      { type: "doc:updated" },
      { type: "doc:updated", doc_ref: "D-12" },
      // A ref that is not one is dropped, and the event is about any Doc, as one from an older server.
      { type: "doc:updated" },
      { type: "doc:updated" },
      { type: "actors:updated" },
      { type: "channels:updated" },
      { type: "inbox:updated" },
      { type: "trace:new" },
    ]);
  });

  it("passes on what one Run is doing, and hears what it cannot read of that as a change of any Run (T-1742)", () => {
    const activity = { run_id: "run-1", summary: "Thinking…", last_activity_at: "2026-12-23T16:00:00.000Z" };
    const { heard, latest } = connected();
    latest().says({ type: "ready" });
    heard.length = 0;
    latest().says({ type: "run:status", activity });
    latest().says({ type: "run:status", activity: { ...activity, summary: null } });
    latest().says({ type: "run:status", activity: { ...activity, summary: 5 } });
    latest().says({ type: "run:status", activity: null });
    expect(heard).toEqual([
      { type: "run:status", activity },
      { type: "run:status", activity: { ...activity, summary: null } },
      { type: "run:status" },
      { type: "run:status" },
    ]);
  });

  it("passes on which Tasks changed and that no wake did, and takes what it cannot read as any change (T-2122)", () => {
    const { heard, latest } = connected();
    latest().says({ type: "ready" });
    heard.length = 0;
    latest().says({ type: "task:updated", task_refs: ["T-3", "t-12"] });
    for (const task_refs of [[], ["T-3", "D-3"], ["T-3", 12], "T-3", null, Array.from({ length: 101 }, (_, index) => `T-${index + 1}`)]) latest().says({ type: "task:updated", task_refs });
    for (const wakes_changed of [false, true, 0, null, "false"]) latest().says({ type: "conv:updated", conversation_id: "c1", wakes_changed });
    latest().says({ type: "conv:receipts", conversation_id: "c1", wakes_changed: false });
    const line = { type: "conv:updated", conversation_id: "c1" };
    expect(heard).toEqual([
      { type: "task:updated", task_refs: ["T-3", "T-12"] },
      ...Array.from({ length: 6 }, () => ({ type: "task:updated" })),
      { ...line, wakes_changed: false },
      line, line, line, line,
      { type: "conv:receipts", conversation_id: "c1" },
    ]);
  });

  it("answers the server's heartbeat", () => {
    const { latest } = connected();
    latest().opens();

    latest().says({ type: "ping" });

    expect(latest().sent.at(-1)).toEqual({ type: "pong" });
  });
});

describe("a lost connection", () => {
  it("is tried again after a wait that doubles up to a quarter of a minute", () => {
    expect([0, 1, 2, 3, 4, 5, 9].map((failures) => retryDelayMs(failures, 1))).toEqual([
      1_000, 2_000, 4_000, 8_000, 15_000, 15_000, 15_000,
    ]);
    // Spread over the upper half of the wait.
    expect([retryDelayMs(2, 0), retryDelayMs(2, 0.5)]).toEqual([2_000, 3_000]);
  });

  it("reconnects, and says so, until the server is back", () => {
    const { sockets, heard, latest } = connected();
    latest().says({ type: "ready" });
    heard.length = 0;

    latest().ends();
    expect([heard, sockets.length]).toEqual([["offline"], 1]);
    vi.advanceTimersByTime(999);
    expect(sockets.length).toBe(1);
    vi.advanceTimersByTime(1);
    expect(sockets.length).toBe(2);

    // The second failure in a row waits twice as long.
    latest().ends();
    vi.advanceTimersByTime(1_999);
    expect(sockets.length).toBe(2);
    vi.advanceTimersByTime(1);
    expect(sockets.length).toBe(3);

    latest().opens();
    latest().says({ type: "ready" });
    expect(heard).toEqual(["offline", "connecting", "offline", "connecting", "live", "ready"]);
    expect(latest().sent).toEqual([{ type: "auth", token: "pier_usr_mine" }]);
  });

  it("starts its waits over once a connection was accepted", () => {
    const { sockets, latest } = connected();
    latest().ends();
    vi.advanceTimersByTime(1_000);
    latest().ends();
    vi.advanceTimersByTime(2_000);
    latest().says({ type: "ready" });

    latest().ends();
    vi.advanceTimersByTime(1_000);

    expect(sockets.length).toBe(4);
  });

  it("is retried at once when asked during backoff, without opening duplicate sockets", () => {
    const { events, sockets, latest } = connected();

    events.resume();
    expect(sockets.length).toBe(1);

    latest().ends();
    events.resume();
    expect(sockets.length).toBe(2);
    // Repeated resume calls right after opening the fresh connecting socket do not open a third socket.
    events.resume();
    expect(sockets.length).toBe(2);
    // The wait that was cut short opens nothing more.
    vi.advanceTimersByTime(40_000);
    expect(sockets.length).toBe(2);
  });

  it("is noticed by its silence, and the dead socket is not listened to again", () => {
    const { sockets, heard, latest } = connected(45_000);
    const first = latest();
    first.says({ type: "ready" });
    vi.advanceTimersByTime(30_000);
    first.says({ type: "ping" });
    vi.advanceTimersByTime(44_999);
    expect(heard.at(-1)).toBe("ready");

    vi.advanceTimersByTime(1);
    expect([heard.at(-1), first.closedWith]).toEqual(["offline", 1000]);

    // Whatever the dead socket still does is ignored: no event, and no second retry when it finally closes.
    first.says({ type: "run:status" });
    first.ends();
    expect(heard.at(-1)).toBe("offline");
    vi.advanceTimersByTime(1_000);
    expect(sockets.length).toBe(2);
    vi.advanceTimersByTime(10_000);
    expect(sockets.length).toBe(2);
  });
});

describe("a refused token", () => {
  it("ends the connection for good", () => {
    const { events, sockets, heard, latest } = connected();
    latest().opens();

    latest().ends(4401);
    vi.advanceTimersByTime(120_000);
    events.resume();

    expect([sockets.length, heard]).toEqual([1, ["connecting", "unauthenticated"]]);
  });
});

function signedIn(items: Map<string, string>, key: string, actorId: string): void {
  items.set("pier.sessionKey", key);
  items.set("pier.sessionActor", JSON.stringify({ sessionKey: key, actor: { id: actorId, handle: actorId, kind: "human", role: "member" } }));
}

function withKey() {
  const items = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (name: string) => items.get(name) ?? null,
    setItem: (name: string, value: string) => void items.set(name, value),
    removeItem: (name: string) => void items.delete(name),
  });
  signedIn(items, "key-1", "actor-me");
  const sockets: FakeSocket[] = [];
  const heard: string[] = [];
  connectEvents({
    url: "ws://pier.test/ws/web",
    onReady: () => heard.push("ready"),
    onEvent: () => undefined,
    onLiveness: () => undefined,
    onUnauthenticated: () => heard.push("unauthenticated"),
    open: (_url, listener) => {
      const socket = new FakeSocket(listener);
      sockets.push(socket);
      return socket;
    },
  });
  return { items, sockets, heard };
}

describe("a refused sign-in key", () => {
  afterEach(() => void vi.unstubAllGlobals());

  it("tries once more under the new key when the same person signed in again meanwhile", async () => {
    const { items, sockets, heard } = withKey();
    sockets[0]!.opens();
    signedIn(items, "key-2", "actor-me");
    sockets[0]!.ends(4401);
    await vi.waitFor(() => expect(sockets.length).toBe(2));
    sockets[1]!.opens();
    expect(sockets[1]!.sent).toEqual([{ type: "auth", session_key: "key-2" }]);
    expect(heard).toEqual([]);

    // Refused under the new key as well: that one counts.
    sockets[1]!.ends(4401);
    await vi.waitFor(() => expect(heard).toEqual(["unauthenticated"]));
    expect(sockets.length).toBe(2);
  });

  it("authenticates with the key of the moment it connected, which matches the cookie sent then", () => {
    const { items, sockets } = withKey();
    signedIn(items, "key-2", "actor-me");
    sockets[0]!.opens();
    expect(sockets[0]!.sent).toEqual([{ type: "auth", session_key: "key-1" }]);
  });

  it("signs out when another person signed in, or nobody did", async () => {
    const { items, sockets, heard } = withKey();
    sockets[0]!.opens();
    signedIn(items, "key-2", "actor-other");
    sockets[0]!.ends(4401);
    await vi.waitFor(() => expect(heard).toEqual(["unauthenticated"]));
    expect(sockets.length).toBe(1);
  });
});

describe("foreground resume probe", () => {
  it("probes an authenticated socket with ping/pong, catches up once, and coalesces simultaneous resume triggers", () => {
    const { events, sockets, heard, latest } = connected();
    const first = latest();
    first.opens();
    first.says({ type: "ready" });
    heard.length = 0;

    // An initial pageshow right after ready is coalesced so cold launch does not double-refresh.
    events.resume();
    expect(first.sent.filter((frame) => (frame as { type: string }).type === "ping")).toHaveLength(0);

    // After returning from background, simultaneous visible/pageshow/online calls send one ping and run one catch-up.
    vi.advanceTimersByTime(RESUME_COALESCE_MS);
    events.resume();
    events.resume();
    events.resume();
    expect(first.sent.filter((frame) => (frame as { type: string }).type === "ping")).toHaveLength(1);

    // Server heartbeat or normal traffic during a probe does not resolve the probe early; only pong proves round-trip liveness.
    first.says({ type: "ping" });
    expect(first.sent.at(-1)).toEqual({ type: "pong" });
    expect(heard).toEqual([]);

    first.says({ type: "pong" });
    expect(heard).toEqual(["resumed"]);

    // Trailing resume events in the same wake burst right after a fast pong are also coalesced.
    vi.advanceTimersByTime(RESUME_COALESCE_MS - 1);
    events.resume();
    expect(first.sent.filter((frame) => (frame as { type: string }).type === "ping")).toHaveLength(1);

    // An unsolicited pong outside a probe is ignored.
    first.says({ type: "pong" });
    expect(heard).toEqual(["resumed"]);
    expect(sockets).toHaveLength(1);
  });

  it("drops a silently dead socket after the 3s probe budget, reconnects immediately, and ignores late frames from the old socket", () => {
    const { events, sockets, heard, latest } = connected(45_000);
    const first = latest();
    first.opens();
    first.says({ type: "ready" });
    heard.length = 0;

    vi.advanceTimersByTime(10_000);
    events.resume();
    expect(first.sent.at(-1)).toEqual({ type: "ping" });

    // Still waiting just before the 3s budget expires.
    vi.advanceTimersByTime(RESUME_PROBE_TIMEOUT_MS - 1);
    expect(sockets).toHaveLength(1);
    expect(heard).toEqual([]);

    // Budget expires: old socket is closed, liveness reports offline (for identity verification), and a fresh socket opens immediately.
    vi.advanceTimersByTime(1);
    expect(first.closedWith).toBe(1000);
    expect(sockets).toHaveLength(2);
    expect(heard).toEqual(["offline", "connecting"]);

    const second = latest();
    second.opens();
    second.says({ type: "ready" });
    expect(heard).toEqual(["offline", "connecting", "live", "ready"]);

    // Late pong, event, or close from the dead first socket never affects the new live socket.
    first.says({ type: "pong" });
    first.says({ type: "task:updated" });
    first.ends();
    expect(heard).toEqual(["offline", "connecting", "live", "ready"]);
    expect(sockets).toHaveLength(2);
  });

  it("reconnects immediately when a probed socket resets or throws on send, then falls back to normal backoff if the fresh attempt fails", () => {
    const { events, sockets, heard, latest } = connected();
    const first = latest();
    first.opens();
    first.says({ type: "ready" });
    heard.length = 0;

    vi.advanceTimersByTime(5_000);
    first.throwOnSend = true;
    events.resume();
    expect(sockets).toHaveLength(2);
    expect(heard).toEqual(["offline", "connecting"]);

    // If the network is actually down and the new socket fails immediately, normal backoff takes over (no tight loop).
    const second = latest();
    second.ends();
    expect(heard).toEqual(["offline", "connecting", "offline"]);
    expect(sockets).toHaveLength(2);
    vi.advanceTimersByTime(999);
    expect(sockets).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(sockets).toHaveLength(3);

    // Same immediate replacement when a probed socket resets with close code 1006 mid-probe.
    const third = latest();
    third.opens();
    third.says({ type: "ready" });
    heard.length = 0;
    vi.advanceTimersByTime(5_000);
    events.resume();
    third.ends(1006);
    expect(sockets).toHaveLength(4);
    expect(heard).toEqual(["offline", "connecting"]);
  });

  it("replaces a stale unauthenticated socket stuck across sleep without disturbing a freshly opened socket", () => {
    const { events, sockets, heard, latest } = connected(45_000);
    const first = latest();
    first.opens();
    // Never receives `ready`; phone sleeps for 10s then resumes.
    vi.advanceTimersByTime(10_000);
    events.resume();

    expect(first.closedWith).toBe(1000);
    expect(sockets).toHaveLength(2);
    expect(heard).toEqual(["connecting", "offline", "connecting"]);
  });
});

describe("closing", () => {
  it("stops everything: no retry, no callbacks from a socket that was let go", () => {
    const { events, sockets, heard, latest } = connected();
    const first = latest();
    first.says({ type: "ready" });
    heard.length = 0;

    vi.advanceTimersByTime(5_000);
    events.resume();
    events.close();
    first.says({ type: "pong" });
    first.says({ type: "run:status" });
    first.ends();
    vi.advanceTimersByTime(120_000);
    events.resume();

    expect([sockets.length, heard, first.closedWith]).toEqual([1, [], 1000]);
  });

  it("cancels a pending retry", () => {
    const { events, sockets, latest } = connected();
    latest().ends();

    events.close();
    vi.advanceTimersByTime(120_000);

    expect(sockets.length).toBe(1);
  });
});

it("never reconnects a page socket under a key that no longer belongs to it", () => {
  const open = vi.fn();
  const refused = vi.fn();
  const socket = connectEvents({
    url: "ws://pier.test/ws/web",
    sessionKey: () => undefined,
    open,
    onReady: () => {},
    onEvent: () => {},
    onLiveness: () => {},
    onUnauthenticated: refused,
  });
  expect(open).not.toHaveBeenCalled();
  expect(refused).toHaveBeenCalledOnce();
  socket.close();
});

it("drops a connection if the person changes before it can send its sign-in frame", () => {
  let key: string | undefined = "mine";
  const sockets: FakeSocket[] = [];
  const refused = vi.fn();
  const events = connectEvents({
    url: "ws://pier.test/ws/web",
    sessionKey: () => key,
    open: (_url, listener) => {
      const socket = new FakeSocket(listener);
      sockets.push(socket);
      return socket;
    },
    onReady: () => {},
    onEvent: () => {},
    onLiveness: () => {},
    onUnauthenticated: refused,
  });
  key = undefined;
  sockets[0]!.opens();
  expect(sockets[0]!.sent).toEqual([]);
  expect(sockets[0]!.closedWith).toBe(1000);
  expect(refused).toHaveBeenCalledWith("mine");
  events.close();
});
