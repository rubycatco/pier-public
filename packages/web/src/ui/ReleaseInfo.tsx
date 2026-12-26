import type { Dialog } from "@base-ui/react/dialog";
import { useEffect } from "react";

import { AgentTag, ALERT, CHIP, GROUP_LABEL, LINK, NOTICE_BAR, OUTLINE_BUTTON, PRIMARY_BUTTON, TONE } from "@pier/design/bits";
import { ModalDialog } from "@pier/design/kit";

import { reloadFromNetwork } from "../pwa/serviceWorker.ts";
import {
  formatBuildSummary,
  formatBuiltTimestamp,
  formatVersionLabel,
  groupChangelogEntries,
  hasReleaseBuild,
  pageReleaseTracker,
  publicReleaseNotes,
} from "../release.ts";
import { BOARD_HASH, isPlainLeftClick, navigateHash } from "../routes.ts";
import { summarizeUndeployedPrs } from "../tasks/mergedPrs.ts";
import { BOARD_VIEW_FOR_NOT_IN_BUILD } from "../tasks/taskFormDrafts.ts";
import {
  messageOf,
  useChangelog,
  useDisplayTimeZone,
  useServerVersion,
  useSession,
  useTasksUndeployed,
} from "./session.ts";

/** Server version metadata and stale-build detection (`GET /api/version` only; never reads undeployed Tasks). */
function useReleaseVersion() {
  const { effective: displayTimeZone } = useDisplayTimeZone();
  const versionQuery = useServerVersion();
  const discovery = versionQuery.data;
  const { baseline, stale } = pageReleaseTracker.observe(discovery);
  return {
    versionQuery,
    discovery,
    baseline,
    stale,
    hasBuild: hasReleaseBuild(discovery),
    versionLabel: formatVersionLabel(discovery),
    buildSummary: formatBuildSummary(discovery, undefined, displayTimeZone),
  };
}

/** Summarizes merged Task PRs not live yet; fetches `GET /api/tasks?status=done&undeployed=true` only while `enabled`. */
export function useUndeployedReleaseSummary(enabled = true) {
  const undeployedQuery = useTasksUndeployed(enabled);
  return summarizeUndeployedPrs(undeployedQuery.data);
}

export function useReleaseState({ includeUndeployed = true }: { readonly includeUndeployed?: boolean } = {}) {
  const version = useReleaseVersion();
  const undeployedSummary = useUndeployedReleaseSummary(includeUndeployed);
  return {
    ...version,
    undeployedSummary,
  };
}

/** Shown above the active pane once a deployment swaps the running server beneath an already-open tab. */
export function StaleReleaseBanner({ onOpenChangelog }: { onOpenChangelog(): void }) {
  const { stale, versionLabel } = useReleaseVersion();
  if (!stale) return null;

  return (
    <div
      role="status"
      className={`${NOTICE_BAR} flex flex-wrap items-center justify-center gap-x-3 gap-y-1 px-4 py-1.5 text-center text-xs`}
    >
      <span>
        Server updated to <span className="font-mono font-medium">{versionLabel}</span>. Reload to load the latest page.
      </span>
      <span className="inline-flex items-center gap-2">
        <button
          type="button"
          onClick={onOpenChangelog}
          className="font-medium underline decoration-amber-600/70 underline-offset-2 hover:decoration-2 dark:decoration-amber-400"
        >
          Changelog
        </button>
        <button
          type="button"
          onClick={() => reloadFromNetwork()}
          className="rounded bg-amber-900 px-2 py-0.5 font-medium text-amber-50 transition-colors hover:bg-amber-800 dark:bg-amber-200 dark:text-amber-950 dark:hover:bg-white"
        >
          Reload
        </button>
      </span>
    </div>
  );
}

/** Read-only dialog displaying the full server version metadata (`Commit` and `Built` time) and recent changelog. */
export function ReleaseDialog({
  open,
  onClose,
  finalFocus,
}: {
  readonly open: boolean;
  onClose(): void;
  readonly finalFocus?: Dialog.Popup.Props["finalFocus"];
}) {
  const { effective: displayTimeZone } = useDisplayTimeZone();
  const { boardView } = useSession();
  const { versionQuery, discovery, baseline, stale, hasBuild, undeployedSummary, versionLabel } = useReleaseState({
    includeUndeployed: open,
  });
  const changelog = useChangelog(discovery?.commit, open);
  const { refetch: refetchVersion } = versionQuery;

  useEffect(() => {
    if (open) void refetchVersion();
  }, [open, refetchVersion]);

  const commit = discovery?.commit?.trim() || undefined;
  const builtAt = discovery?.built_at?.trim() || undefined;
  const publicNotes = publicReleaseNotes(discovery);
  const entries = changelog.data?.entries ?? [];
  const groups = groupChangelogEntries(entries);

  const subtitle =
    discovery === undefined ? (
      <span>{versionQuery.error === null ? "Checking server version…" : messageOf(versionQuery.error)}</span>
    ) : !hasBuild ? (
      <span>Running from source without a release manifest.</span>
    ) : commit === undefined && builtAt === undefined ? undefined : (
      <div className="space-y-0.5">
        {commit !== undefined && (
          <p>
            Commit{" "}
            <code className="rounded bg-ink-100 px-1 py-0.5 font-mono text-[11px] break-all text-ink-800 box-decoration-clone dark:bg-ink-900 dark:text-ink-200">
              {commit}
            </code>
          </p>
        )}
        {builtAt !== undefined && (
          <p>
            Built <time dateTime={builtAt}>{formatBuiltTimestamp(builtAt, undefined, displayTimeZone).full}</time>
          </p>
        )}
      </div>
    );

  return (
    <ModalDialog open={open} onClose={onClose} finalFocus={finalFocus} title={versionLabel} subtitle={subtitle}>
      {stale && (
        <div
          role="status"
          className={`${NOTICE_BAR} flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 text-xs`}
        >
          <p className="min-w-0 flex-1 break-words">
            This tab loaded an older build (<span className="font-mono">{formatVersionLabel(baseline)}</span>). Reload to
            load the latest page.
          </p>
          <button type="button" onClick={() => reloadFromNetwork()} className={`${PRIMARY_BUTTON} shrink-0 text-xs`}>
            Reload page
          </button>
        </div>
      )}

      {undeployedSummary !== null && (
        <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 border-b border-hairline bg-ink-50 px-4 py-2.5 text-xs text-ink-900 dark:bg-ink-900 dark:text-ink-100">
          <p className="min-w-0 flex-1 break-words">{undeployedSummary.sentence}</p>
          <a
            href={BOARD_HASH}
            onClick={(event) => {
              boardView.update(BOARD_VIEW_FOR_NOT_IN_BUILD);
              onClose();
              if (!isPlainLeftClick(event)) return;
              event.preventDefault();
              navigateHash(BOARD_HASH, "push");
            }}
            className={`shrink-0 ${LINK}`}
          >
            Open in Board
          </a>
        </div>
      )}

      {changelog.data === undefined ? (
        changelog.error === null ? (
          <p className="px-4 py-6 text-sm text-ink-500">Loading changelog…</p>
        ) : (
          <div className="space-y-3 px-4 py-5">
            <p role="alert" className={ALERT}>
              {messageOf(changelog.error)}
            </p>
            <button type="button" className={OUTLINE_BUTTON} onClick={() => void changelog.refetch()}>
              Try again
            </button>
          </div>
        )
      ) : groups.length === 0 && publicNotes !== undefined ? (
        <p className="px-4 py-6 text-sm text-ink-500">
          <a href={publicNotes.notes} target="_blank" rel="noreferrer" className={LINK}>
            What changed in {publicNotes.version}
          </a>{" "}
          is on GitHub, with{" "}
          <a href={publicNotes.all} target="_blank" rel="noreferrer" className={LINK}>
            every other release
          </a>
          . Pier does not check for new versions itself.
        </p>
      ) : groups.length === 0 ? (
        <p className="px-4 py-6 text-sm text-ink-500">
          {hasBuild
            ? "No user-visible changes recorded for this build."
            : "No release changelog is bundled with a local source checkout."}
        </p>
      ) : (
        <section aria-label="Recent changes">
          <div className="flex items-center justify-between border-b border-hairline px-4 py-2">
            <h3 className={GROUP_LABEL}>
              Recent changes
            </h3>
            {entries.length >= 50 && (
              <span className="text-[11px] text-ink-400 dark:text-ink-500">Latest 50</span>
            )}
          </div>
          <ul className="divide-y divide-hairline">
            {groups.map((group) => (
              <li key={group.pr} className="flex items-baseline gap-3 px-4 py-2.5 text-sm">
                <span className={`${CHIP} ${TONE.neutral} shrink-0 font-mono`}>#{group.pr}</span>
                <ul className="min-w-0 flex-1 space-y-1.5">
                  {group.notes.map((note, index) => (
                    <li key={index} className="leading-snug break-words text-ink-800 dark:text-ink-100">
                      {note.audience === "agent" && (
                        <span className="mr-1.5 inline-block align-middle">
                          <AgentTag />
                        </span>
                      )}
                      <span className="align-middle">{note.text}</span>
                    </li>
                  ))}
                </ul>
              </li>
            ))}
          </ul>
        </section>
      )}
    </ModalDialog>
  );
}
