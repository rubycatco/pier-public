/**
 * What the daemon and the server say to each other about `pier bg --wake` (T-1712).
 *
 * Before such a process is started, the server is asked whether the Run may be woken where it works, and says at which
 * hop and from where in the conversation: what `pier wake` would write down as it is set. Nothing is started without a
 * yes. An older server never answers, which counts as a no.
 *
 * Once its command ended by itself, the end is sent until the server says it took it: at once, on each new connection,
 * and again when no answer came for a while, whatever else happens. The server writes each down once however often it
 * hears of it, so an answer that was lost costs nothing.
 */

import { randomUUID } from "node:crypto";

import {
  BACKGROUND_WAKES_LIMITS,
  type BackgroundWakeAnswerFrame,
  type BackgroundWakeDto,
  type BackgroundWakeGrant,
  type BackgroundWakesTakenFrame,
  type DaemonFrame,
} from "@pier/shared/protocol";

import { BackgroundRefusal } from "./backgroundProcesses.ts";

export interface WakeReports {
  /** What the server grants the Run; refused with why, in words for the agent. */
  grant(runId: string): Promise<BackgroundWakeGrant>;
  /** Sends what is owed and not on its way already. `again`: all of it, as on a new connection. */
  send(options?: { readonly again: boolean }): void;
  answered(frame: BackgroundWakeAnswerFrame | BackgroundWakesTakenFrame): void;
  close(): void;
}

export interface WakeReportsOptions {
  readonly connected: () => boolean;
  readonly send: (frame: DaemonFrame) => void;
  /** The ends still to be taken, oldest first. */
  readonly owed: () => readonly BackgroundWakeDto[];
  /** The server took these. */
  readonly taken: (ids: readonly string[]) => void;
  readonly answerMs?: number;
  /** How long an end that was sent may go without an answer before it is sent again. */
  readonly retryMs?: number;
}

const NOT_STARTED = "Nothing was started; leave out --wake to start it without being woken.";

/** As many as one frame takes, and one at least. */
export function firstBatch(owed: readonly BackgroundWakeDto[]): BackgroundWakeDto[] {
  const batch: BackgroundWakeDto[] = [];
  let bytes = 0;
  for (const wake of owed) {
    bytes += Buffer.byteLength(JSON.stringify(wake));
    if (batch.length > 0 && (batch.length >= BACKGROUND_WAKES_LIMITS.wakes || bytes > BACKGROUND_WAKES_LIMITS.bytes)) break;
    batch.push(wake);
  }
  return batch;
}

export function createWakeReports(options: WakeReportsOptions): WakeReports {
  const retryMs = options.retryMs ?? 30_000;
  const asked = new Map<string, (answer: BackgroundWakeAnswerFrame | string) => void>();
  /** When each was sent last. */
  const sentAt = new Map<string, number>();

  const send: WakeReports["send"] = ({ again } = { again: false }) => {
    if (!options.connected()) return;
    if (again) sentAt.clear();
    const now = Date.now();
    const batch = firstBatch(options.owed().filter(({ id }) => now - (sentAt.get(id) ?? Number.NEGATIVE_INFINITY) >= retryMs));
    if (batch.length === 0) return;
    for (const { id } of batch) sentAt.set(id, now);
    options.send({ type: "bg:wakes", wakes: batch });
  };
  const retry = setInterval(send, retryMs);
  retry.unref();

  return {
    async grant(runId) {
      if (!options.connected()) throw new BackgroundRefusal(`This machine is not connected to the server, which is to wake you. ${NOT_STARTED}`);
      const requestId = randomUUID();
      const answer = new Promise<BackgroundWakeAnswerFrame | string>((resolve) => asked.set(requestId, resolve));
      const timer = setTimeout(
        () => asked.get(requestId)?.("The server did not say whether it can wake you: it may be older than --wake, or restarting."),
        options.answerMs ?? 10_000,
      );
      try {
        options.send({ type: "bg:wake_request", request_id: requestId, run_id: runId });
        const said = await answer;
        if (typeof said === "string") throw new BackgroundRefusal(`${said} ${NOT_STARTED}`);
        if (said.grant === null) throw new BackgroundRefusal(`${said.refused ?? "The server cannot wake you here."} ${NOT_STARTED}`);
        return said.grant;
      } finally {
        clearTimeout(timer);
        asked.delete(requestId);
      }
    },
    send,
    answered(frame) {
      if (frame.type === "bg:wake_answer") return asked.get(frame.request_id)?.(frame);
      for (const id of frame.ids) sentAt.delete(id);
      options.taken(frame.ids);
      // What did not fit the frame before.
      send();
    },
    close() {
      clearInterval(retry);
      for (const answer of asked.values()) answer("Pier's daemon on this machine is stopping.");
    },
  };
}
