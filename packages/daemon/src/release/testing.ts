import type { ChangelogResponse } from "@pier/shared/protocol";

import type { DaemonRelease, PierVersions, ServerRelease } from "./pierVersions.ts";

/**
 * Versions a test decides: what the server runs (undefined: not known, as when it did not answer), and its
 * changelog from each deployment to each, which may be still to come. One the test did not give could not be had.
 */
export function fakeVersions(server: ServerRelease | null | undefined, daemon: DaemonRelease = { version: "0.1.0", sha: undefined }) {
  const changelogs = new Map<string, ChangelogResponse | "pending">();
  /** Each changelog asked for, as `since>through`. */
  const asked: string[] = [];
  const versions: PierVersions = {
    daemon,
    refresh: () => {},
    server: () => (state.server === undefined ? { state: "failed" } : { state: "known", value: state.server }),
    changes: (_runId, since, through) => {
      asked.push(`${since}>${through}`);
      const changelog = changelogs.get(`${since} ${through}`);
      if (changelog === undefined) return { state: "failed" };
      return changelog === "pending" ? { state: "pending" } : { state: "known", value: changelog };
    },
  };
  const state = {
    server,
    versions,
    asked,
    /** The server's changes for agents from `since` to `through`. */
    changelog(since: string, through: string, entries: ChangelogResponse["entries"], continuous = true): void {
      changelogs.set(`${since} ${through}`, { commit: through, continuous, entries });
    },
    /** The changes from `since` to `through` have been asked for, and the answer is still to come. */
    pending(since: string, through: string): void {
      changelogs.set(`${since} ${through}`, "pending");
    },
  };
  return state;
}
