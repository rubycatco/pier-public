/**
 * The daemon's connection to the server: a WebSocket that is kept open, and
 * reopened whenever it drops.
 *
 * The link announces the daemon with `runner:ready` each time it connects.
 * Frames that report something the server cannot work out for itself (a turn's
 * end, a Run's stop) wait for the next connection when there is none; the rest
 * are only worth sending now.
 *
 * A frame written to a connection that is going down may never arrive, and
 * nothing says so. Frames sent with `repeatAs` are therefore sent again at the
 * start of each later connection, until the server has answered one of those
 * connections' announcements: it reads frames in order, so its `runner:welcome`
 * means it has read everything sent before the announcement. Those sent with `keepUntil` are also sent again on
 * every later connection until then, once a server did answer: the server that took them may have stopped since,
 * and the next one has them only so (a side question's answer, T-849). One no server has answered yet is kept
 * until one does, whatever its time: what it carries, such as the usage it reports, must not be lost.
 *
 * A server can also be reached and say nothing: it takes the connection and never finishes the handshake, or answers
 * heartbeats and never the announcement, and until it does it gives this runner no work. Both are given up after a
 * while and tried again (T-1596). The waits between attempts grow until a `runner:welcome` comes, not only until a
 * connection opens, so that a server that takes connections and drops them is not called without pause.
 *
 * A server that is restarting closes the connection with 1012 (Service Restart), and the proxy in front of it may
 * refuse a new one with 503 until it is back: the link reconnects at once and says nothing alarming.
 *
 * With an `outbox`, what is kept is also written there (T-1138): a daemon that stops or dies before the server
 * confirmed a frame leaves it for the next daemon, whose Runs went on meanwhile. The next sends it first.
 */

import { readFile, rename, writeFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";

import WebSocket from "ws";

import { panelAnswerFrameSchema, parseFrame, serverFrameSchema } from "@pier/shared/core";
import {
  DAEMON_CONNECT_PATH,
  HEARTBEAT_INTERVAL_MS,
  type DaemonFrame,
  type RunnerReadyFrame,
  type ServerFrame,
} from "@pier/shared/protocol";

import { runnerDigest } from "./runnerDigest.ts";

export interface ServerLinkOptions {
  /** Base URL of the Pier server, such as `http://127.0.0.1:3000`. */
  readonly serverUrl: string;
  readonly runnerToken: string;
  /** The announcement to send on each new connection, as things stand at that moment. */
  readonly ready: () => RunnerReadyFrame;
  /** A frame from the server. Heartbeats are answered here and not passed on. */
  readonly onFrame: (frame: ServerFrame) => void;
  readonly heartbeatMs?: number;
  /** Wait before the first reconnection attempt; doubled after each failure, up to `reconnectMaxMs`. */
  readonly reconnectBaseMs?: number;
  readonly reconnectMaxMs?: number;
  /** How long the server may take to accept a connection. */
  readonly handshakeMs?: number;
  /** How long it may then take to answer the announcement. */
  readonly welcomeMs?: number;
  /** Where the frames still to be sent are kept for the next daemon, with what the last one left there (`openOutbox`). */
  readonly outbox?: Outbox;
}

export interface ServerLink {
  readonly connected: boolean;
  /**
   * Sends a frame. With `keep`, a frame that cannot be sent now is sent once the link is back.
   * With `repeatAs`, it is also sent again at the start of each later connection until the server has
   * answered an announcement that followed it; a later frame of the same name takes its place. With `keepUntil`
   * as well (milliseconds since the epoch), until then, answered or not. The server must take such a frame twice
   * as it takes it once.
   */
  send(frame: DaemonFrame, options?: { readonly keep: boolean; readonly repeatAs?: string; readonly keepUntil?: number }): void;
  /** Closes the link for good, after trying to send `last`. */
  close(last?: DaemonFrame): Promise<void>;
  /** Settles once what is kept now is written to the `outbox`, also after `close`; fails while it cannot be, and tries again. */
  flushed(): Promise<void>;
}

/** Enough for every Run of a busy machine to end while the server is away, and for the ends of a long connection's latest Runs. */
const MAX_KEPT_FRAMES = 1_000;

const HANDSHAKE_MS = 15_000;
/**
 * The server records what was kept before it answers, up to `MAX_KEPT_FRAMES` one after another, at some 40 ms each.
 * Given up sooner, it would be sent all of them again on top of those it is still at.
 */
const WELCOME_MS = 120_000;

interface KeptFrame {
  readonly frame: DaemonFrame;
  readonly repeatAs: string | undefined;
  readonly keepUntil?: number | undefined;
  /** A server answered an announcement that followed it: from then on it is kept only until `keepUntil`. */
  arrived?: boolean;
}

/** Whether a kept frame is still to be sent on a new connection. */
const stillKept = (each: KeptFrame, now: number): boolean => !each.arrived || (each.keepUntil !== undefined && each.keepUntil > now);

/** Between two tries to read what an earlier daemon left, and how many there are: a busy disk, or too many open files, pass. */
const READ_AGAIN_MS = 500;
const READ_TRIES = 10;

export interface Outbox {
  readonly path: string;
  /** What an earlier daemon left to be sent, as it was read once: whoever goes by it goes by the same as the link that sends it. */
  readonly left: readonly KeptFrame[];
  /** Whether there is a file that could not be read: it is put beside before another is written in its place. */
  readonly unread: boolean;
}

/** `outbox.json`: what is kept, with the runner it was kept for (`runnerDigest` of its token). */
interface OutboxFile {
  readonly runner: string;
  readonly frames: readonly { frame: DaemonFrame; repeatAs?: string | null | undefined; keepUntil?: number | null | undefined }[];
}

/**
 * Opens the outbox, with what a daemon before kept for the same runner. A machine paired anew, with another token, sends nothing kept for
 * the pairing before: it may carry what one server's agents said, such as a side question's answer, to another.
 */
export async function openOutbox(path: string, runnerToken: string, againMs = READ_AGAIN_MS): Promise<Outbox> {
  for (let tries = 1; ; tries += 1) {
    try {
      // oxlint-disable-next-line no-await-in-loop
      return { path, left: leftIn(path, await readFile(path, "utf8"), runnerDigest(runnerToken)), unread: false };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { path, left: [], unread: false };
      if (tries === READ_TRIES) {
        console.error(`Reading ${path} failed ${READ_TRIES} times; what an earlier daemon left to be sent is not sent:`, error);
        return { path, left: [], unread: true };
      }
      // oxlint-disable-next-line no-await-in-loop
      await sleep(againMs);
    }
  }
}

/** The server drops an answer it does not take without a word, while its call would count as answered. */
const canBeSent = (frame: DaemonFrame | undefined): frame is DaemonFrame => frame != null && (frame.type !== "panel:answer" || panelAnswerFrameSchema.safeParse(frame).success);

function leftIn(path: string, text: string, runner: string): KeptFrame[] {
  let outbox: Partial<OutboxFile>;
  try {
    outbox = (JSON.parse(text) ?? {}) as Partial<OutboxFile>;
  } catch {
    return [];
  }
  if (outbox.runner !== runner || !Array.isArray(outbox.frames)) {
    if (outbox.runner !== undefined && outbox.runner !== runner) console.warn(`${path} was kept for another runner token; it is not sent.`);
    return [];
  }
  return (outbox.frames as readonly (OutboxFile["frames"][number] | null)[]).flatMap((each) => {
    if (!canBeSent(each?.frame)) {
      console.error(`Something kept in ${path} is not what it should be; it is not sent.`);
      return [];
    }
    const { frame, repeatAs, keepUntil } = each!;
    return [{ frame, repeatAs: repeatAs ?? undefined, ...(keepUntil == null ? {} : { keepUntil }) }];
  });
}

/** Puts a file that could not be read where nothing takes its place. */
async function putBeside(path: string): Promise<void> {
  const beside = `${path}.unread-${Date.now()}`;
  try {
    await rename(path, beside);
    console.error(`${path}, which could not be read, is ${beside} now.`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

/** The names (`repeatAs`) of what an earlier daemon left to be sent for this runner. */
export const leftToSend = ({ left }: Outbox): ReadonlySet<string> => new Set(left.flatMap(({ repeatAs }) => (repeatAs === undefined ? [] : [repeatAs])));

/** A failure without a report can still be followed by what the model wrote. Even a partial report counts. */
export function leftAnswers({ left }: Outbox): ReadonlyMap<string, "report" | "empty"> {
  const answers = new Map<string, "report" | "empty">();
  for (const { frame } of left) {
    if (frame.type !== "panel:answer" || answers.get(frame.panel_run_id) === "report") continue;
    answers.set(frame.panel_run_id, frame.output?.trim() ? "report" : "empty");
  }
  return answers;
}

/** Service Restart's wait: short, and spread so that daemons do not all come back at once. */
const restartWaitMs = (): number => 50 + 200 * Math.random();

/** Service Restart: the server goes away and another, or this one restarted, takes the daemon at once. */
const CLOSE_RESTARTING = 1012;

export function connectToServer(options: ServerLinkOptions): ServerLink {
  const heartbeatMs = options.heartbeatMs ?? HEARTBEAT_INTERVAL_MS;
  const reconnectBaseMs = options.reconnectBaseMs ?? 500;
  const reconnectMaxMs = options.reconnectMaxMs ?? 15_000;
  const welcomeMs = options.welcomeMs ?? WELCOME_MS;
  const url = new URL(DAEMON_CONNECT_PATH, options.serverUrl);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";

  /** In the order they were sent. Those without `repeatAs` are here only while there is no connection. */
  const runner = runnerDigest(options.runnerToken);
  let kept: KeptFrame[] = [...(options.outbox?.left ?? [])];
  /** Writes to the `outbox`, one at a time, each with what is kept when it begins. Never rejects: see `unwritten`. */
  let written: Promise<void> = Promise.resolve();
  let writing = false;
  let changed = false;
  /** Why the last write failed, while what is kept is not on disk: `flushed` fails, and tries again, until one works. */
  let unwritten: Error | undefined;
  let unread = options.outbox?.unread === true;
  const keepWritten = (): void => {
    if (options.outbox === undefined) return;
    changed = true;
    if (writing) return;
    writing = true;
    const { path } = options.outbox;
    written = (async () => {
      try {
        while (changed) {
          changed = false;
          const now = Date.now();
          const frames = kept.filter((each) => stillKept(each, now)).map(({ frame, repeatAs, keepUntil }) => ({ frame, repeatAs, keepUntil }));
          const outbox: OutboxFile = { runner, frames };
          // Until that works, nothing counts as kept: `flushed` tries again.
          if (unread) await putBeside(path);
          unread = false;
          await writeFile(`${path}.tmp`, `${JSON.stringify(outbox)}\n`, { mode: 0o600 });
          await rename(`${path}.tmp`, path);
        }
        unwritten = undefined;
      } catch (error) {
        console.error(`Keeping the frames still to be sent in ${path} failed.`, error);
        unwritten = error instanceof Error ? error : new Error(String(error));
      } finally {
        // At once, so that a frame kept from here on starts another write.
        writing = false;
      }
    })();
  };
  /** What was sent before this connection's announcement, and is known to have arrived once the server answers it. */
  let announcedAfter: ReadonlySet<KeptFrame> = new Set();
  let socket: WebSocket | undefined;
  let open = false;
  let closed = false;
  let failures = 0;
  let everConnected = false;
  /** Whether the current run of failed attempts has been reported; the rest of it is retried quietly. */
  let failureReported = false;
  let lastHeardAt = 0;
  let reconnectTimer: NodeJS.Timeout | undefined;

  const transmit = (frame: DaemonFrame): void => socket?.send(JSON.stringify(frame));

  const connect = (): void => {
    const current = new WebSocket(url, {
      headers: { authorization: `Bearer ${options.runnerToken}` },
      handshakeTimeout: options.handshakeMs ?? HANDSHAKE_MS,
    });
    socket = current;
    let reason = "";
    let wasOpen = false;
    /** The connection was refused with 503 while the server restarts: tried again quietly. */
    let restarting = false;
    let unanswered: NodeJS.Timeout | undefined;

    current.on("open", () => {
      if (!everConnected) console.log(`Connected to ${options.serverUrl}.`);
      everConnected = true;
      wasOpen = true;
      open = true;
      lastHeardAt = Date.now();
      unanswered = setTimeout(() => {
        reason = `it did not answer this daemon within ${welcomeMs / 1_000} s`;
        current.terminate();
      }, welcomeMs);
      // What happened while the link was down first, so the announcement that follows is read in its light.
      kept = kept.filter((each) => stillKept(each, Date.now()));
      for (const { frame } of kept) transmit(frame);
      kept = kept.filter((each) => each.repeatAs !== undefined);
      announcedAfter = new Set(kept);
      keepWritten();
      transmit(options.ready());
    });
    current.on("message", (data) => {
      lastHeardAt = Date.now();
      const parsed = parseFrame(serverFrameSchema, data.toString());
      if (!parsed.ok) {
        console.warn(`The server sent a frame this daemon does not understand: ${parsed.message}`);
        return;
      }
      if (parsed.value.type === "runner:welcome" && socket === current) {
        clearTimeout(unanswered);
        if (failureReported) console.log(`Connected to ${options.serverUrl} again.`);
        failureReported = false;
        failures = 0;
        for (const each of announcedAfter) each.arrived = true;
        kept = kept.filter((each) => stillKept(each, Date.now()));
        announcedAfter = new Set();
        keepWritten();
      }
      if (parsed.value.type === "ping") transmit({ type: "pong" });
      else if (parsed.value.type !== "pong") options.onFrame(parsed.value);
    });
    current.on("unexpected-response", (_request, response) => {
      if (response.statusCode === 503) {
        // The proxy in front of a server that is restarting: a later attempt reaches it.
        restarting = true;
      } else {
        console.error(
          response.statusCode === 401
            ? "The server refused this daemon's runner token. Check PIER_RUNNER_TOKEN."
            : `The server answered the daemon's connection with HTTP ${response.statusCode}.`,
        );
        failureReported = true;
      }
      current.terminate();
    });
    // Reported by `close`, which always follows.
    current.on("error", (error) => {
      reason = error.message;
    });
    current.on("close", (code, said) => {
      clearTimeout(unanswered);
      if (socket !== current) return;
      if (reason === "") reason = said.toString();
      open = false;
      socket = undefined;
      if (closed) return;
      if (code === CLOSE_RESTARTING && wasOpen) {
        console.log(`${options.serverUrl} is restarting; reconnecting.`);
        // Not a failure: no growing wait.
        reconnectTimer = setTimeout(connect, restartWaitMs());
        return;
      }
      // Refused while the server restarts: tried again as any failure is, but nothing is said of it.
      if (restarting) failureReported = true;
      // Once per run of failures: a daemon that cannot reach its server must not look like one that is connected.
      if (!failureReported) {
        const why = reason === "" ? "" : ` (${reason})`;
        console.error(
          wasOpen
            ? `Lost the connection to ${options.serverUrl}${why}; reconnecting.`
            : `Cannot reach ${options.serverUrl}${why}. Retrying until it answers.`,
        );
        failureReported = true;
      }
      failures += 1;
      const wait = Math.min(reconnectBaseMs * 2 ** Math.min(failures - 1, 20), reconnectMaxMs);
      // Spread out, so that daemons cut off together do not all return together.
      reconnectTimer = setTimeout(connect, wait * (0.8 + 0.4 * Math.random()));
    });
  };
  connect();

  const heartbeat = setInterval(() => {
    if (!open || socket === undefined) return;
    // `terminate` fires `close`, which reconnects.
    if (lastHeardAt < Date.now() - 3 * heartbeatMs) socket.terminate();
    else transmit({ type: "ping" });
  }, heartbeatMs);
  heartbeat.unref();

  return {
    get connected() {
      return open;
    },

    send(frame, { keep, repeatAs, keepUntil } = { keep: false }) {
      if (closed) {
        // Nothing more is sent: what is kept is only for the next daemon, in the `outbox`.
        if (!keep || options.outbox === undefined) return;
      } else {
        if (open) transmit(frame);
        if (repeatAs === undefined && (open || !keep)) return;
      }
      if (repeatAs !== undefined) kept = kept.filter((each) => each.repeatAs !== repeatAs);
      kept.push({ frame, repeatAs, keepUntil });
      if (kept.length > MAX_KEPT_FRAMES) kept.shift();
      keepWritten();
    },

    flushed() {
      if (unwritten !== undefined && !writing) keepWritten();
      return written.then(() => {
        if (unwritten !== undefined) throw unwritten;
      });
    },

    close(last) {
      closed = true;
      clearInterval(heartbeat);
      clearTimeout(reconnectTimer);
      const current = socket;
      // Settles once what is kept is written, too.
      if (current === undefined) return written;
      return new Promise<void>((resolve) => {
        current.once("close", () => resolve());
        if (open && last !== undefined) transmit(last);
        current.close(1000);
        // A peer that never answers the close must not keep the daemon from exiting.
        setTimeout(() => current.terminate(), 2_000).unref();
      }).then(() => written);
    },
  };
}
