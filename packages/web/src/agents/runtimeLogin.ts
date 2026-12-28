/**
 * What a runtime's usage card says of signing it in by a one-time code (ui/RuntimeSignIn.tsx, T-2266). The computer
 * keeps the sign-in and the server says how it stands (protocol/runtimeLogins.ts), so a page that was closed, reloaded
 * or opened on another device shows the same code again. Only how one ended is told to the page that saw it wait: the
 * server goes on naming the last that ended. This tab therefore keeps the id of the one it saw, never its link or code.
 *
 * | The server says                      | The card shows                                                        |
 * |--------------------------------------|-----------------------------------------------------------------------|
 * | one waits, with a code               | the code                                                              |
 * | one waits, its code has expired      | that it has, until the computer says how it ended                     |
 * | the one this tab saw wait has ended  | how, until it is closed                                               |
 * | another has ended                    | nothing                                                               |
 * | nothing yet, as while it is away     | that it is asked, where this tab saw one wait                         |
 * | none, as after the server restarted  | the code this tab saw, while it works; then that nobody knows the end |
 *
 * Whichever ended, the account may be another: the first time this tab hears of an end, the usage is read anew and no
 * attempt to spend a limit reset begun before goes on (`endOf`).
 */

import { loginRuntime, usageRuntimes, type RunnerDto, type RuntimeCatalogDto, type RuntimeLoginDto, type RuntimeUsageResponse } from "@pier/shared/protocol";

/** A sign-in that waits for its owner, with the code to confirm. */
export interface SignInCode {
  readonly id: string;
  readonly url: string;
  readonly code: string;
  readonly expiresAt: string;
  readonly note: string | undefined;
}

export type SignIn =
  | { readonly kind: "starting" }
  | { readonly kind: "unread"; readonly id: string }
  | { readonly kind: "code"; readonly code: SignInCode }
  | { readonly kind: "expired"; readonly id: string; readonly message: string }
  | { readonly kind: "ended"; readonly login: RuntimeLoginDto };

const EXPIRED = "The code has expired. Waiting for the computer to say how the sign-in ended.";
const FORGOTTEN = "Pier restarted meanwhile and does not know how the sign-in ended.";

/** The code in an answer, where it holds one. */
export function codeIn(login: RuntimeLoginDto | null | undefined): SignInCode | undefined {
  if (login?.status !== "waiting") return undefined;
  const { id, verification_url: url, user_code: code, expires_at: expiresAt, note } = login;
  return url === undefined || code === undefined || expiresAt === undefined ? undefined : { id, url, code, expiresAt, note };
}

const works = (code: SignInCode, now: number): boolean => Date.parse(code.expiresAt) > now;

/**
 * How the sign-in stands. `answer`: what the server last said, undefined before it did. `seen`: the last code this page
 * showed. `watched`: the id of the one this tab saw wait and not end. `now`: by the server's clock.
 */
export function signInNow({
  answer,
  seen,
  watched,
  now,
}: {
  readonly answer: RuntimeLoginDto | null | undefined;
  readonly seen: SignInCode | undefined;
  readonly watched: string | undefined;
  readonly now: number;
}): SignIn | undefined {
  if (answer?.status === "waiting") {
    const code = codeIn(answer);
    return code !== undefined && works(code, now) ? { kind: "code", code } : { kind: "expired", id: answer.id, message: answer.message ?? EXPIRED };
  }
  if (watched === undefined) return undefined;
  if (answer !== null && answer !== undefined) return answer.id === watched ? { kind: "ended", login: answer } : undefined;
  if (seen?.id === watched && works(seen, now)) return { kind: "code", code: seen };
  if (answer === undefined) return { kind: "unread", id: watched };
  return { kind: "ended", login: { id: watched, status: "unknown", message: FORGOTTEN } };
}

/** Whether the server may still have something new to say of it. */
export const stillOpen = (answer: RuntimeLoginDto | null | undefined, watched: string | undefined): boolean =>
  answer?.status === "waiting" || (answer == null && watched !== undefined);

/**
 * Names how one ended, in an answer that says so: with its status, as one nobody knew the end of may turn out to have
 * gone through.
 */
export const endOf = (answer: RuntimeLoginDto | null | undefined): string | undefined =>
  answer == null || answer.status === "waiting" ? undefined : `${answer.id} ${answer.status}`;

/** A request for a code whose outcome is not known: the computer may have been asked for one all the same. */
export interface Unanswered {
  /** What the server said before it, where the page had read that. */
  readonly before: RuntimeLoginDto | null | undefined;
  /** By this page's clock, when a code would have come, or the server given up on one. */
  readonly until: number;
  /** What went wrong with it. */
  readonly failure: string;
  /** The server said so itself, which is told at once: it may refuse one, or go away while the computer goes on. */
  readonly refused: boolean;
}

/**
 * What became of such a request, once the server was read again at `readAt`: the sign-in it began has
 * `ended`, or it began none (`none`). Undefined while a code may still come; one that waits shows by itself.
 */
export function foundOut(asked: Unanswered, answer: RuntimeLoginDto | null | undefined, readAt: number): "ended" | "none" | undefined {
  if (answer?.status === "waiting") return undefined;
  if (answer && asked.before !== undefined && answer.id !== asked.before?.id) return "ended";
  return readAt > asked.until ? "none" : undefined;
}

/** `14 minutes`, `1 minute`, and by the second in the last one: `40 seconds`. */
export function timeLeft(expiresAt: string, now: number): string {
  const seconds = Math.max(0, Math.ceil((Date.parse(expiresAt) - now) / 1000));
  const [count, unit] = seconds > 60 ? [Math.floor(seconds / 60), "minute"] : [seconds, "second"];
  return `${count} ${unit}${count === 1 ? "" : "s"}`;
}

/** What to say of how one ended: `fine` where it went through or was called off, else a warning. */
export function endSays(login: RuntimeLoginDto, runtime: string, computer: string): { readonly text: string; readonly tone: "fine" | "warn" } {
  switch (login.status) {
    case "signed_in":
      return { text: login.message ?? `${runtime} on ${computer} is signed in${login.email === undefined ? "" : ` to ${login.email}`}.`, tone: "fine" };
    case "cancelled":
      return login.message === undefined ? { text: "Sign-in cancelled.", tone: "fine" } : { text: `Sign-in cancelled. ${login.message}`, tone: "warn" };
    case "unknown":
      return { text: `${login.message ?? "It is not known how the sign-in ended."} This card shows the account ${runtime} is on.`, tone: "warn" };
    default:
      return { text: login.message ?? "The sign-in failed.", tone: "warn" };
  }
}

/** The runtime said that its sign-in on the computer must be renewed: at the last read, or when read again since. */
export const signedOut = (usage: RuntimeUsageResponse | undefined): boolean =>
  usage !== undefined && (usage.usage.status === "reauth_required" || usage.refresh_failed?.status === "reauth_required");

/** The daemon's list of what the runtimes offer says that this one is signed in nowhere. */
export const listedSignedOut = (catalog: RuntimeCatalogDto | undefined): boolean => catalog?.status === "unavailable" && catalog.signed_out === true;

/**
 * Whether the runtime has to be signed in, by its usage and by the daemon's list. The two do not come together: the
 * server goes on answering with the last usage read, of an account signed out since, and the list follows a sign-in by
 * some seconds. The list does not say when it was made, so `listedSince` is when this page first saw it say that the
 * runtime is signed in nowhere, by the server's clock: only usage read after that is newer.
 */
export const needsSignIn = (usage: RuntimeUsageResponse | undefined, listedSince: number | undefined): boolean =>
  signedOut(usage) || (listedSince !== undefined && (usage?.usage.status !== "available" || Date.parse(usage.read_at) <= listedSince));

/** The account the runtime is on as far as its usage tells: not that of an earlier read once it has to be signed in. */
export const accountInUse = (usage: RuntimeUsageResponse | undefined, listedSince?: number): string | undefined =>
  usage?.usage.status === "available" && !needsSignIn(usage, listedSince) ? usage.usage.account : undefined;

/** Whose account signs a runtime in, and how its page takes the code. */
interface Vendor {
  /** On the button that opens the page. */
  readonly name: string;
  /** Where the code is confirmed. */
  readonly where: string;
  /** What is done with the code there: a link that holds the code leaves nothing to type. */
  readonly verb: "Enter" | "Confirm";
  /** Where the account allows signing in by a code. */
  readonly setting?: string | undefined;
  /** The runtime's command, which the owner may use on the computer themselves: it is on the same account. */
  readonly command: string;
  /** What the runtime does by itself on a Mac, which Pier cannot stop. */
  readonly onMac?: string | undefined;
}

const VENDORS: Readonly<Record<string, Vendor>> = {
  codex: { name: "ChatGPT", where: "in ChatGPT", verb: "Enter", command: "codex", setting: "In ChatGPT, open Settings → Security." },
  grok: {
    name: "xAI",
    where: "at accounts.x.ai",
    verb: "Confirm",
    command: "grok",
    onMac: "On a Mac, Grok also opens this page in that computer's own browser. You can leave it there.",
  },
};

export const vendorOf = (runtime: string): Vendor => VENDORS[runtime] ?? { name: "the sign-in page", where: "on its sign-in page", verb: "Enter", command: runtime };

/** Whether the computer may be a Mac: one of no known kind may be. */
export const maybeMac = (runner: Pick<RunnerDto, "machine">): boolean => runner.machine?.device?.startsWith("linux") !== true;

/**
 * The runtimes on a computer with a usage card: those whose usage can be asked (`usageRuntimes`), and those signed in
 * nowhere that Pier signs in by a code, as the card is where that begins.
 */
export const usageCards = (runner: Pick<RunnerDto, "runtimes" | "disabled_runtimes">): string[] => {
  const asked = usageRuntimes(runner);
  return Object.entries(runner.runtimes ?? {})
    .filter(
      ([runtime, catalog]) =>
        asked.includes(runtime) ||
        (listedSignedOut(catalog) && loginRuntime(runtime) !== undefined && !runner.disabled_runtimes?.includes(runtime)),
    )
    .map(([runtime]) => runtime);
};

/** What a tab keeps of the sign-ins on a computer: the id of the one it saw wait, and the last end it heard of. */
type Kept = "waiting" | "ended";
const keyName = (kept: Kept, runnerId: string, runtime: string): string => `pier.signIn.${kept}.${runnerId}.${runtime}`;

/** Also after the page was reloaded. */
export function keptSignIn(kept: Kept, runnerId: string, runtime: string): string | undefined {
  try {
    return sessionStorage.getItem(keyName(kept, runnerId, runtime)) ?? undefined;
  } catch {
    return undefined;
  }
}

export function keepSignIn(kept: Kept, runnerId: string, runtime: string, value: string | undefined): void {
  try {
    if (value === undefined) sessionStorage.removeItem(keyName(kept, runnerId, runtime));
    else sessionStorage.setItem(keyName(kept, runnerId, runtime), value);
  } catch {
    // Without storage it is known for as long as the card is shown.
  }
}
