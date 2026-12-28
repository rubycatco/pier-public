/**
 * The runtime of a Run that runs in a process of its own (T-1138), for end-to-end tests that kill the daemon: a
 * Run's process loads it from this module (`RunProcessConfig.driverModule`), so the test steers it through files.
 *
 * In `$HELD_RUNTIME_DIR`, each turn writes `turn-<n>-<pid>.txt` with its input as it begins, waits for `finish-<n>`,
 * then answers in the conversation its messages came from with `done <n>`, by the Run's own `pier` command. Where it
 * finds `limit-<n>` instead, the turn ends as one that reached its account's usage limit, for an hour. Each session
 * writes `session-<n>-<pid>.txt` as it is opened, with the id of the one it goes on from.
 */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { scriptedDriver } from "../../packages/daemon/src/runtime/testing.ts";
import type { RuntimeDriver } from "../../packages/daemon/src/runtime/runtimeSession.ts";

const directory = process.env.HELD_RUNTIME_DIR ?? "";

function pier(env: Readonly<Record<string, string | null>> | undefined, ...args: string[]): Promise<number> {
  const environment: NodeJS.ProcessEnv = { ...process.env };
  for (const [name, value] of Object.entries(env ?? {})) {
    if (value === null) delete environment[name];
    else environment[name] = value;
  }
  return new Promise((resolve, reject) => {
    const child = spawn("pier", args, { env: environment, stdio: "ignore" });
    child.on("error", reject);
    child.on("close", (code) => resolve(code ?? -1));
  });
}

/** The number of the next `what-<n>-…` file. */
const numbered = async (what: string): Promise<number> => (await readdir(directory)).filter((name) => name.startsWith(`${what}-`)).length + 1;

const LIMIT = "The account's usage limit is reached.";

export default async (): Promise<RuntimeDriver> => {
  const driver = scriptedDriver(async (turn) => {
    const n = await numbered("turn");
    await writeFile(join(directory, `turn-${n}-${process.pid}.txt`), turn.input);
    while (!existsSync(join(directory, `finish-${n}`))) {
      if (existsSync(join(directory, `limit-${n}`))) throw new Error(LIMIT);
      await sleep(20);
    }
    turn.say(`turn ${n} done`);
    const conversation = /<pier-messages conversation="([^"]+)"/.exec(turn.input)?.[1];
    if (conversation !== undefined) await pier(turn.options.env, "send", conversation, `done ${n}`);
  });
  return {
    ...driver,
    async open(options, onEvent) {
      await writeFile(join(directory, `session-${await numbered("session")}-${process.pid}.txt`), options.resume ?? "");
      return driver.open(options, (event) =>
        onEvent(
          event.kind === "turn_ended" && event.outcome.kind === "failed" && event.outcome.reason.includes(LIMIT)
            ? { ...event, outcome: { ...event.outcome, failure: "quota", limitType: "five_hour", resetsAt: new Date(Date.now() + 60 * 60_000).toISOString() } }
            : event,
        ),
      );
    },
  };
};
