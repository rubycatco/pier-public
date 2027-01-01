/**
 * The sign-in a called model's runtime is given (T-2544). Codex and Grok get a copy of the owner's in its own home, without
 * what renews it: a session that used that up could not save the new one, and would sign the owner out. So the copy has to
 * last as long as the call may. Claude Code's is in the system's keychain, where its session reads it as a Run's does.
 *
 * A key the owner set in the daemon's environment is not passed on: it lasts, and the model could read it.
 */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { formatMinute } from "@pier/shared/protocol";

import { grokEnv, grokSignInEndsEarly } from "../runtime/grokHome.ts";
import type { RuntimeKind } from "../runtime/runtimeSession.ts";
import type { ExecPlace } from "./execPlace.ts";

type Json = Record<string, unknown>;
const record = (value: unknown): Json | undefined => (typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Json) : undefined);

/** Where the copy is, for the runtime to be told. */
export const signInPath = (kind: RuntimeKind, { home }: ExecPlace): string | undefined =>
  kind === "codex" ? join(home, ".codex", "auth.json") : kind === "grok" ? join(home, "grok-auth.json") : undefined;

const sourceOf = (kind: RuntimeKind, pierHome: string): string =>
  kind === "codex" ? join(process.env.CODEX_HOME || join(homedir(), ".codex"), "auth.json") : grokEnv(pierHome).GROK_AUTH_PATH!;

/** When a JSON Web Token ends, in epoch milliseconds; undefined for anything else. */
function endOfToken(token: unknown): number | undefined {
  try {
    const { exp } = JSON.parse(Buffer.from(String(token).split(".")[1] ?? "", "base64url").toString("utf8")) as { exp?: unknown };
    return typeof exp === "number" ? exp * 1_000 : undefined;
  } catch {
    return undefined;
  }
}

/** The sign-in without what renews it, and when it ends; undefined when it holds none Pier may pass on. */
export function withoutRenewal(kind: RuntimeKind, signIn: unknown): { readonly copy: unknown; readonly endsAt: number | undefined } | undefined {
  const given = record(signIn);
  if (given === undefined) return undefined;
  if (kind === "codex") {
    const tokens = record(given.tokens);
    if (typeof tokens?.access_token !== "string" || tokens.access_token === "") return undefined;
    const { OPENAI_API_KEY: _key, ...rest } = given;
    return { copy: { ...rest, OPENAI_API_KEY: null, tokens: { ...tokens, refresh_token: "" } }, endsAt: endOfToken(tokens.access_token) };
  }
  const entries = Object.entries(given).flatMap(([name, value]) => {
    const entry = record(value);
    if (typeof entry?.expires_at !== "string") return [];
    const { refresh_token: _renews, ...rest } = entry;
    return [[name, rest] as const];
  });
  if (entries.length === 0) return undefined;
  const ends = entries.map(([, entry]) => Date.parse(String(entry.expires_at)));
  return { copy: Object.fromEntries(entries), endsAt: Math.min(...ends) };
}

/**
 * Copies the sign-in of `kind` to `place`, good for at least `forMs`; `renew` makes the owner's own runtime use its sign-in,
 * with `env` added to its environment, which renews one that ends before that. Throws with why it cannot be used.
 */
export async function copySignIn(kind: RuntimeKind, place: ExecPlace, { pierHome, forMs, renew }: { readonly pierHome: string; readonly forMs: number; readonly renew: (env: Readonly<Record<string, string>>) => Promise<unknown> }): Promise<void> {
  const to = signInPath(kind, place);
  if (to === undefined) return;
  const read = async () => withoutRenewal(kind, JSON.parse(await readFile(sourceOf(kind, pierHome), "utf8").catch(() => "null")));
  const lasts = (found: Awaited<ReturnType<typeof read>>): boolean => found !== undefined && (found.endsAt === undefined || found.endsAt - Date.now() >= forMs);
  let found = await read();
  if (found !== undefined && !lasts(found)) {
    await renew(kind === "grok" ? grokSignInEndsEarly(forMs) : {}).catch(() => undefined);
    found = await read();
  }
  if (found === undefined) throw new Error(`${kind} is not signed in on this computer in a way Pier passes on: sign it in there with an account, not with a key.`);
  if (!lasts(found)) throw new Error(`The sign-in of ${kind} on this computer ends ${formatMinute(new Date(found.endsAt!).toISOString())}, before the call may, and ${kind} did not renew it when Pier had it try: see that the computer is online, or sign ${kind} in there again.`);
  await mkdir(dirname(to), { recursive: true, mode: 0o700 });
  await writeFile(to, JSON.stringify(found.copy), { mode: 0o600 });
}
