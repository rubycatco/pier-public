/**
 * Pure formatting and in-memory staleness tracking for the running server's
 * release metadata (`GET /api/version`) and deployment changelog (`GET /api/changelog`).
 */

import type { ChangelogResponse, DiscoveryResponse } from "@pier/shared/protocol";

import { COMMIT_PATTERN, readPageBuild, VERSION_PATTERN } from "./pwa/viewSourceBanner.ts";
import { formatBuiltTimestamp } from "./time.ts";

export { formatBuiltTimestamp };

export type ReleaseBuildInfo = Pick<DiscoveryResponse, "version" | "commit" | "built_at">;

export interface ChangelogNote {
  readonly text: string;
  readonly audience?: "agent" | undefined;
}

export interface ChangelogPullRequestGroup {
  readonly pr: number;
  readonly notes: readonly ChangelogNote[];
}

const LONG_HEX_SEGMENT = /\b([0-9a-f]{7})[0-9a-f]{5,33}\b/gi;

/** First 7 characters of a commit SHA, or undefined when absent. */
export function shortCommit(commit: string | undefined): string | undefined {
  const trimmed = commit?.trim();
  if (trimmed === undefined || trimmed === "") return undefined;
  return /^[0-9a-f]{8,40}$/i.test(trimmed) ? trimmed.slice(0, 7) : trimmed;
}

/** Shortens embedded 40-character commit SHAs in untagged build versions such as `0.0.0-<sha>`. */
export function compactVersion(version: string): string {
  return version.trim().replace(LONG_HEX_SEGMENT, "$1");
}

/** True when the server reported at least one packaged release field. */
export function hasReleaseBuild(info: ReleaseBuildInfo | undefined): boolean {
  if (info === undefined) return false;
  return Boolean(info.version?.trim() || info.commit?.trim() || info.built_at?.trim());
}

/**
 * Primary label for the server version:
 * - `Pier` while discovery has not answered yet,
 * - `Pier v0.4.2` or `Pier 0.0.0-5436f5f` for a packaged release,
 * - `Pier 5436f5f` when only a commit is present,
 * - `Pier · dev` for a local source checkout without a release manifest.
 */
export function formatVersionLabel(info: ReleaseBuildInfo | undefined): string {
  if (info === undefined) return "Pier";
  const version = info.version?.trim();
  if (version !== undefined && version !== "") return `Pier ${compactVersion(version)}`;
  const short = shortCommit(info.commit);
  if (short !== undefined) return `Pier ${short}`;
  if (info.built_at?.trim()) return "Pier";
  return "Pier · dev";
}

/**
 * Compact second line shown directly in the sidebar so touch screens without hover
 * still display the commit and build time (`Built`, never deployment time).
 */
export function formatBuildSummary(
  info: ReleaseBuildInfo | undefined,
  now: Date = new Date(),
  timeZone?: string,
): string | undefined {
  if (info === undefined) return undefined;
  const short = shortCommit(info.commit);
  const builtRaw = info.built_at?.trim();
  const built = builtRaw ? `Built ${formatBuiltTimestamp(builtRaw, now, timeZone).short}` : undefined;
  if (short !== undefined && built !== undefined) return `${short} · ${built}`;
  if (short !== undefined) return `Commit ${short}`;
  return built;
}

const PUBLIC_RELEASES = "https://github.com/rubycatco/pier-public/releases";

/**
 * Where a server built from the published source finds what changed (T-1733). Such a source names its version and
 * no commit, and has no changelog of its own; a deployed build names its commit and has one.
 */
export function publicReleaseNotes(info: ReleaseBuildInfo | undefined): { readonly version: string; readonly notes: string; readonly all: string } | undefined {
  const version = info?.version?.trim();
  if (version === undefined || info?.commit?.trim() || !VERSION_PATTERN.test(version)) return undefined;
  return { version, notes: `${PUBLIC_RELEASES}/tag/${version}`, all: PUBLIC_RELEASES };
}

/** Hover and focus tooltip text for the sidebar version control. */
export function formatReleaseTip(
  info: ReleaseBuildInfo | undefined,
  stale = false,
  now: Date = new Date(),
  timeZone?: string,
): string {
  const suffix = stale ? "Server updated; view changelog or reload" : "View changelog";
  if (info === undefined) return "View Pier version and changelog";
  if (!hasReleaseBuild(info)) return `Running from source without a release manifest — ${suffix}`;
  const parts = [formatVersionLabel(info)];
  const commit = info.commit?.trim();
  if (commit) parts.push(`Commit ${commit.slice(0, 12)}`);
  const built = info.built_at?.trim();
  if (built) parts.push(`Built ${formatBuiltTimestamp(built, now, timeZone).full}`);
  return `${parts.join(" · ")} — ${suffix}`;
}

/** Canonical identity of a packaged server build, or undefined for an unversioned source checkout. */
export function releaseFingerprint(info: ReleaseBuildInfo | undefined): string | undefined {
  if (info === undefined) return undefined;
  const commit = info.commit?.trim() ?? "";
  const version = info.version?.trim() ?? "";
  const builtAt = info.built_at?.trim() ?? "";
  if (commit === "" && version === "" && builtAt === "") return undefined;
  return `${commit}\n${version}\n${builtAt}`;
}

export interface ReleaseObservation {
  readonly baseline: ReleaseBuildInfo | undefined;
  readonly stale: boolean;
}

export interface ReleaseTracker {
  /** Records the first `/api/version` answer seen by this page load and reports whether `latest` moved to a different build. */
  observe(latest: ReleaseBuildInfo | undefined): ReleaseObservation;
}

/** True when two commits, full or abbreviated, or two versions name the same build. */
export function sameBuild(a: string, b: string): boolean {
  const x = a.trim().toLowerCase();
  const y = b.trim().toLowerCase();
  return x === y || (COMMIT_PATTERN.test(x) && COMMIT_PATTERN.test(y) && (x.startsWith(y) || y.startsWith(x)));
}

/** What the server says of its build in the terms the page knows its own: its commit for a commit, else its version. */
function serverBuildFor(pageBuild: string | undefined, server: ReleaseBuildInfo): string | undefined {
  if (pageBuild === undefined) return undefined;
  if (!COMMIT_PATTERN.test(pageBuild)) return server.version?.trim() || undefined;
  const commit = server.commit?.trim();
  return commit !== undefined && COMMIT_PATTERN.test(commit) ? commit : undefined;
}

/**
 * Tracks the server release that was running when this browser document first booted,
 * purely in memory (no DB cursor and no localStorage).
 *
 * With `pageBuild`, the commit or version this page was built from, a server reporting another one makes the page
 * stale from the first answer on (T-579): the service worker may serve the previous build's cached page after a
 * deploy, and that page's first answer already comes from the new server.
 */
export function createReleaseTracker(pageBuild?: string): ReleaseTracker {
  let recorded = false;
  let baseline: ReleaseBuildInfo | undefined;

  return {
    observe(latest) {
      if (latest === undefined) {
        return { baseline, stale: false };
      }
      const snapshot: ReleaseBuildInfo = {
        version: latest.version,
        commit: latest.commit,
        built_at: latest.built_at,
      };
      const serverBuild = serverBuildFor(pageBuild, snapshot);
      const otherBuild = serverBuild === undefined ? undefined : !sameBuild(pageBuild!, serverBuild);
      if (!recorded) {
        recorded = true;
        baseline = snapshot;
        return { baseline, stale: otherBuild === true };
      }
      if (otherBuild !== undefined) return { baseline, stale: otherBuild };
      const initialFp = releaseFingerprint(baseline);
      const latestFp = releaseFingerprint(snapshot);
      // Two unversioned local dev restarts share `undefined` and do not nag to reload;
      // any transition to a different packaged build (forward deploy, rebuild, or rollback) does.
      const stale = latestFp !== undefined && latestFp !== initialFp;
      return { baseline, stale };
    },
  };
}

/** Singleton tracker scoped to the current browser document load. */
export const pageReleaseTracker: ReleaseTracker = createReleaseTracker(
  readPageBuild(typeof document === "undefined" ? undefined : document),
);

/** Groups consecutive changelog notes belonging to the same pull request, preserving server order. */
export function groupChangelogEntries(
  entries: ChangelogResponse["entries"],
): ChangelogPullRequestGroup[] {
  const groups: { pr: number; notes: ChangelogNote[] }[] = [];
  for (const entry of entries) {
    const note: ChangelogNote =
      entry.audience === undefined ? { text: entry.text } : { text: entry.text, audience: entry.audience };
    const previous = groups.at(-1);
    if (previous !== undefined && previous.pr === entry.pr) {
      previous.notes.push(note);
    } else {
      groups.push({ pr: entry.pr, notes: [note] });
    }
  }
  return groups;
}
