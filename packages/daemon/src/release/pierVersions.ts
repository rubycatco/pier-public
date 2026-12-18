/**
 * What this machine knows of the versions of Pier it works with: the server's, asked anew on each connection
 * (a deployment always drops the connection), and its own. What changed for agents between two of the server's
 * deployments is asked of the server only when a session needs it, and kept here for the rest of the process:
 * the server's changelog of a deployment never changes.
 *
 * Nothing waits for the server: each question says at once whether its answer is known, still to come, or could
 * not be had. One that could not be had is asked again a while later.
 */

import { RUN_ID_HEADER, underServer, type ChangelogResponse } from "@pier/shared/protocol";

/** The server's release as `/api/version` names it. */
export interface ServerRelease {
  readonly version: string;
  /** 40 hex digits; absent when the server does not say. */
  readonly commit?: string | undefined;
}

/** This daemon, and the CLI its Runs call: one build. */
export interface DaemonRelease {
  readonly version: string;
  /** The full commit it was built from; undefined when it does not know. */
  readonly sha: string | undefined;
}

/** What is known of a question to the server now. */
export type Answer<T> = { readonly state: "pending" } | { readonly state: "failed" } | { readonly state: "known"; readonly value: T };

export interface PierVersions {
  readonly daemon: DaemonRelease;
  /** Ask the server again what it runs. Called on each connection. */
  refresh(): void;
  /** What the server runs; null when it names no release, as a server run from a checkout does. */
  server(): Answer<ServerRelease | null>;
  /**
   * The server's changes for agents after the deployment `since`, up to the deployment `through`, asked as the Run
   * `runId` when they have not been. Failed also when the server runs another deployment by now.
   */
  changes(runId: string, since: string, through: string): Answer<ChangelogResponse>;
}

export interface PierVersionsOptions {
  readonly serverUrl: string;
  readonly runnerToken: string;
  readonly daemon: DaemonRelease;
  /** What the server runs, as known already: a Run's process is told it by the daemon that starts it (T-1138). */
  readonly server?: ServerRelease | null | undefined;
  /** How long a question that found no answer is not asked again. */
  readonly retryAfterMs?: number;
  readonly fetch?: typeof fetch;
  readonly now?: () => number;
}

const RETRY_AFTER_MS = 5 * 60 * 1_000;
const REQUEST_TIMEOUT_MS = 30_000;

const SHA = /^[0-9a-f]{40}$/;
const VERSION = /^[0-9A-Za-z.+_-]{1,100}$/;

/** The release `/api/version` names, or null when it names none that can be used. */
export function serverReleaseOf(said: unknown): ServerRelease | null {
  if (typeof said !== "object" || said === null) return null;
  const { version, commit } = said as Record<string, unknown>;
  if (typeof version !== "string" || !VERSION.test(version)) return null;
  return typeof commit === "string" && SHA.test(commit) ? { version, commit } : { version };
}

function changelogOf(said: unknown): ChangelogResponse | undefined {
  if (typeof said !== "object" || said === null) return undefined;
  const { commit, continuous, entries } = said as Record<string, unknown>;
  if (typeof continuous !== "boolean" || !Array.isArray(entries)) return undefined;
  if (commit !== undefined && (typeof commit !== "string" || !SHA.test(commit))) return undefined;
  const kept: ChangelogResponse["entries"] = [];
  for (const entry of entries as unknown[]) {
    if (typeof entry !== "object" || entry === null) return undefined;
    const { pr, text, audience } = entry as Record<string, unknown>;
    if (!Number.isSafeInteger(pr) || typeof text !== "string") return undefined;
    kept.push({ pr: pr as number, text, ...(audience === "agent" ? { audience } : {}) });
  }
  return { ...(commit === undefined ? {} : { commit }), continuous, entries: kept };
}

/** A question to the server, and what is known of it. */
interface Question<T> {
  readonly askedAt: number;
  answer: Answer<T>;
}

export function pierVersions(options: PierVersionsOptions): PierVersions {
  const fetchFn = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  const retryAfterMs = options.retryAfterMs ?? RETRY_AFTER_MS;

  /** Asks; `undefined` from `asking` means no answer could be had. */
  const ask = <T>(asking: Promise<T | undefined>): Question<T> => {
    const question: Question<T> = { askedAt: now(), answer: { state: "pending" } };
    void asking.then((value) => {
      question.answer = value === undefined ? { state: "failed" } : { state: "known", value };
    });
    return question;
  };
  /** Failed a while ago: to be asked again. */
  const stale = (question: Question<unknown>): boolean => question.answer.state === "failed" && now() - question.askedAt >= retryAfterMs;

  const askServer = async (): Promise<ServerRelease | null | undefined> => {
    try {
      const response = await fetchFn(underServer(options.serverUrl, "/api/version"), { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
      if (!response.ok) return undefined;
      return serverReleaseOf(await response.json());
    } catch {
      return undefined;
    }
  };

  let server: Question<ServerRelease | null> | undefined =
    options.server === undefined ? undefined : { askedAt: now(), answer: { state: "known", value: options.server } };
  const refresh = (): void => {
    server = ask(askServer());
  };

  const askChanges = async (runId: string, since: string, through: string): Promise<ChangelogResponse | undefined> => {
    const url = underServer(options.serverUrl, "/api/changelog");
    url.searchParams.set("since", since);
    url.searchParams.set("audience", "agent");
    try {
      const response = await fetchFn(url, {
        headers: { authorization: `Bearer ${options.runnerToken}`, [RUN_ID_HEADER]: runId },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!response.ok) return undefined;
      const changelog = changelogOf(await response.json());
      if (changelog !== undefined && changelog.commit !== through) {
        // Deployed again between the two questions: these are another deployment's changes. Ask what it runs now.
        refresh();
        return undefined;
      }
      return changelog;
    } catch {
      return undefined;
    }
  };

  /** By `since` and `through`. */
  const changelogs = new Map<string, Question<ChangelogResponse>>();

  return {
    daemon: options.daemon,
    refresh,

    server() {
      if (server === undefined) return { state: "pending" };
      // No answer, and that was a while ago: ask again rather than wait for the next connection.
      if (stale(server)) refresh();
      return server.answer;
    },

    changes(runId, since, through) {
      const key = `${since} ${through}`;
      let question = changelogs.get(key);
      if (question === undefined || stale(question)) {
        question = ask(askChanges(runId, since, through));
        changelogs.set(key, question);
      }
      return question.answer;
    },
  };
}
