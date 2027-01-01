/**
 * `pier daemon login`: adds this computer to a Pier server without carrying a
 * token to it. The server gives a code, which an owner enters in the web page;
 * meanwhile the daemon asks, with a secret only it has, whether it was let in,
 * and keeps the runner token it is then given in `$PIER_HOME/runner.json`.
 */

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import type { ApiErrorResponse, PairingClaimResponse, PairingStartResponse } from "@pier/shared/protocol";

/** What `login` keeps, and the daemon starts with when `PIER_RUNNER_TOKEN` is not set. */
export interface SavedRunner {
  readonly server_url: string;
  readonly runner_name: string;
  readonly runner_token: string;
}

export const savedRunnerPath = (pierHome: string): string => join(pierHome, "runner.json");

/** The runner `login` kept in `pierHome`, if it did. */
export async function readSavedRunner(pierHome: string): Promise<SavedRunner | undefined> {
  let text: string;
  try {
    text = await readFile(savedRunnerPath(pierHome), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  const saved = JSON.parse(text) as Partial<SavedRunner>;
  if (typeof saved.server_url !== "string" || typeof saved.runner_token !== "string" || typeof saved.runner_name !== "string") {
    throw new Error(`${savedRunnerPath(pierHome)} is not what pier daemon login writes. Delete it and log in again.`);
  }
  return saved as SavedRunner;
}

export interface LoginOptions {
  readonly serverUrl: string;
  readonly pierHome: string;
  /** What the computer calls itself, shown to whoever approves it. */
  readonly machine: string;
  /** Told what to show the person at this computer. */
  readonly show: (line: string) => void;
  /** Between asks. Default 2 seconds. */
  readonly pollMs?: number;
  readonly fetch?: typeof fetch;
}

/** Pairs this computer with the server, and resolves with the runner it became once an owner let it in. */
export async function login(options: LoginOptions): Promise<SavedRunner> {
  const { serverUrl, pierHome, machine, show, pollMs = 2_000, fetch: get = fetch } = options;
  const post = async <T>(path: string, body: unknown): Promise<T> => {
    const response = await get(new URL(path, serverUrl), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const parsed = (await response.json().catch(() => ({}))) as T & Partial<ApiErrorResponse>;
    if (!response.ok) throw new Error(parsed.error?.message ?? `${serverUrl} answered ${response.status}.`);
    return parsed;
  };

  const pairing = await post<PairingStartResponse>("/pair/start", { machine });
  const page = new URL(`/#/pair/${pairing.code}`, serverUrl).href;
  show(`To add this computer to ${serverUrl}, open\n\n  ${page}\n\nsigned in as an owner, and check that it shows the code ${pairing.code}.`);
  show(`Waiting for it, until ${new Date(pairing.expires_at).toLocaleTimeString()}…`);

  for (;;) {
    await sleep(pollMs);
    const claimed = await post<PairingClaimResponse>("/pair/claim", { pairing_id: pairing.pairing_id, secret: pairing.secret });
    if (claimed.status === "waiting") continue;
    const saved: SavedRunner = { server_url: serverUrl, runner_name: claimed.runner_name, runner_token: claimed.runner_token };
    await mkdir(pierHome, { recursive: true, mode: 0o700 });
    // Written whole, and readable by this user alone: it is what the daemon signs in with.
    const temporary = `${savedRunnerPath(pierHome)}.${process.pid}`;
    await writeFile(temporary, `${JSON.stringify(saved, null, 2)}\n`, { mode: 0o600 });
    await rename(temporary, savedRunnerPath(pierHome));
    return saved;
  }
}
