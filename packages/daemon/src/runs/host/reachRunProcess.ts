/** How a daemon finds a Run's process and connects to it (T-1138): what the process wrote down, and its hello. */

import { readFile } from "node:fs/promises";
import { connect, type Socket } from "node:net";

import { HOST_PROTOCOLS, line, readMessages, type FromProcess, type RunProcessRecord } from "./hostProtocol.ts";
import { processRecordPath } from "./runProcess.ts";

/** How long a connection may take to say hello. */
const HELLO_WITHIN_MS = 5_000;
/** From when on a hello is worth a line in the log: the process may have been swapped out (T-2376). */
const SLOW_HELLO_MS = 1_000;

/** A Run's process that answered its hello. `listen` hears what it said next, from the first word after the hello. */
export interface Reached {
  readonly socket: Socket;
  readonly hello: Extract<FromProcess, { type: "hello" }>;
  listen(onMessage: (message: FromProcess) => void): void;
}

export const isRunId = (id: string): boolean => /^[0-9a-f-]{36}$/i.test(id);

export async function readRecord(pierHome: string, runId: string): Promise<RunProcessRecord | undefined> {
  try {
    return JSON.parse(await readFile(processRecordPath(pierHome, runId), "utf8")) as RunProcessRecord;
  } catch {
    return undefined;
  }
}

/**
 * Connects to a Run's process and says hello: its answer, or why there is none. What the process says after its
 * hello, even in the same packet (the calls it still waits on, a report), is kept for `listen`, by the same parser.
 */
export const reachRunProcess = (record: RunProcessRecord, version: string): Promise<Reached | { refused: string }> =>
  new Promise((resolve) => {
    const began = Date.now();
    const socket = connect(record.port, "127.0.0.1");
    socket.setNoDelay(true);
    let answered = false;
    let heard: ((message: FromProcess) => void) | undefined;
    const early: FromProcess[] = [];
    const done = (result: Reached | { refused: string }): void => {
      if (answered) return;
      answered = true;
      clearTimeout(timer);
      const took = Date.now() - began;
      if (took >= SLOW_HELLO_MS && !("refused" in result)) console.info(`Run ${record.run_id}: its process took ${(took / 1_000).toFixed(1)} s to answer.`);
      if ("refused" in result) socket.destroy();
      resolve(result);
    };
    const timer = setTimeout(() => done({ refused: "it did not answer" }), HELLO_WITHIN_MS);
    socket.on("error", (error) => done({ refused: error.message }));
    socket.on("close", () => done({ refused: "it closed the connection" }));
    socket.on("connect", () => socket.write(line({ type: "hello", secret: record.secret, protocols: HOST_PROTOCOLS, version })));
    readMessages<FromProcess>(
      socket,
      (message) => {
        if (answered) {
          if (heard === undefined) early.push(message);
          else heard(message);
        } else if (message.type === "hello" && message.run_id === record.run_id) {
          const listen = (onMessage: (message: FromProcess) => void): void => {
            heard = onMessage;
            for (const each of early.splice(0)) onMessage(each);
          };
          done({ socket, hello: message, listen });
        } else {
          done({ refused: message.type === "refused" ? message.reason : "it said something else" });
        }
      },
      (reason) => {
        if (answered) socket.destroy();
        else done({ refused: reason });
      },
    );
  });
