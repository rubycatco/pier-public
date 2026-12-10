/** `pier wake ...`: an agent's own wake at a later time, and calling one off. */

import { parseArgs } from "node:util";

import {
  MAX_WAKE_REASON_LENGTH,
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
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { in: { type: "string" } } });

  if (values.in !== undefined) {
    if (env.PIER_PROXY_URL === undefined) {
      throw new UsageError("pier wake --in works inside a Run: it brings the agent back to the conversation that Run is in.");
    }
    const seconds = secondsIn(values.in);
    if (seconds === undefined || seconds < 1) {
      throw new UsageError(`Say how long from now as a length of time such as 90s, 10m, 2h or 1h30m, not "${values.in}".`);
    }
    const reason = positionals.join(" ").trim();
    if (reason === "") throw new UsageError('Say what to come back for: pier wake --in 10m "look at the review". You are given it back when woken.');
    if (reason.length > MAX_WAKE_REASON_LENGTH) {
      throw new UsageError(`Keep the reason to ${MAX_WAKE_REASON_LENGTH} characters: say where the rest is written down.`);
    }
    const body: SetWakeBody = { in_seconds: seconds, reason };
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
  throw new UsageError('Set a wake with pier wake --in <time> "<reason>", or use pier wake list and pier wake cancel <number>.');
}
