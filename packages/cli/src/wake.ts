/** `pier wake ...`: an agent's own wake at a later time, once or by a rule, and calling one off. */

import { parseArgs } from "node:util";

import {
  EVERY_FORMS,
  MAX_WAKE_REASON_LENGTH,
  parseEvery,
  secondsIn,
  unhandledVerb,
  verbOf,
  type SetWakeBody,
  type WakeResponse,
  type WakesResponse,
} from "@pier/shared/protocol";

import { UsageError, type Client } from "./api.ts";
import { formatWakeCanceled, formatWakes, formatWakeSet } from "./format.ts";

interface WakeContext {
  readonly client: Client;
  readonly env: NodeJS.ProcessEnv;
  readonly show: <T>(response: T, asText: (response: T) => string) => void;
}

const EXIT = { done: 0 } as const;

export async function wakeCommand({ client, env, show }: WakeContext, args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { in: { type: "string" }, every: { type: "string" } },
  });

  if (values.in !== undefined || values.every !== undefined) {
    const flag = values.in === undefined ? "--every" : "--in";
    if (values.in !== undefined && values.every !== undefined) {
      throw new UsageError("Use --in for a wake that comes due once, or --every for one that comes back by a rule: not both.");
    }
    if (env.PIER_PROXY_URL === undefined) {
      throw new UsageError(`pier wake ${flag} works inside a Run: it brings the agent back to the conversation that Run is in.`);
    }
    let when: Pick<SetWakeBody, "in_seconds" | "every">;
    if (values.in !== undefined) {
      const seconds = secondsIn(values.in);
      if (seconds === undefined || seconds < 1) {
        throw new UsageError(`Say how long from now as a length of time such as 90s, 10m, 2h or 1h30m, not "${values.in}".`);
      }
      when = { in_seconds: seconds };
    } else {
      const parsed = parseEvery(values.every ?? "");
      if ("error" in parsed) throw new UsageError(`${parsed.error} pier wake --every takes ${EVERY_FORMS}.`);
      when = { every: values.every?.trim() };
    }
    const reason = positionals.join(" ").trim();
    if (reason === "") {
      throw new UsageError(`Say what to come back for: pier wake ${flag} ${values.in ?? values.every} "look at the review". You are given it back when woken.`);
    }
    if (reason.length > MAX_WAKE_REASON_LENGTH) {
      throw new UsageError(`Keep the reason to ${MAX_WAKE_REASON_LENGTH} characters: say where the rest is written down.`);
    }
    const body: SetWakeBody = { ...when, reason };
    show(await client.post<WakeResponse>("/api/wakes", body), formatWakeSet);
    return EXIT.done;
  }

  const [action, name, ...extra] = positionals;
  const verb = verbOf("wake", action);
  if (verb !== undefined && extra.length === 0) {
    if (verb === "list") {
      const query = name === undefined ? "" : `?conversation=${encodeURIComponent(name)}`;
      show(await client.get<WakesResponse>(`/api/wakes${query}`), (response) => formatWakes(response, new Date()));
      return EXIT.done;
    }
    if (verb === "cancel") {
      if (name === undefined || !/^\d{1,15}$/.test(name)) throw new UsageError("Name the wake by its number: pier wake list shows them.");
      show(await client.post<WakeResponse>(`/api/wakes/${name}/cancel`, {}), ({ wake }) => formatWakeCanceled(wake));
      return EXIT.done;
    }
    return unhandledVerb(verb);
  }
  throw new UsageError(
    'Set a wake with pier wake --in <time> "<reason>" or pier wake --every <rule> "<reason>", or use pier wake list and pier wake cancel <number>.',
  );
}
