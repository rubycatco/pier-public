/**
 * Guard against non-test source files crossing 800 lines or grandfathered large
 * files growing longer without an explicit decision (T-225).
 *
 * When a file exceeds its limit, either:
 *   1. Split the file so it stays within its limit, or
 *   2. Raise its cap in `GRANDFATHERED_MAX_LINES` below with a short comment
 *      explaining why.
 *
 * When a grandfathered file is deleted or shrinks to 800 lines or fewer, remove
 * its entry in the same PR so it cannot silently grow past 800 lines again.
 */

import { globSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("..", import.meta.url));

const MAX_SOURCE_LINES = 800;

/**
 * Existing non-test source files over 800 lines, capped at their current length
 * so they do not grow unchecked. Keep sorted by repository-relative path.
 */
const GRANDFATHERED_MAX_LINES: Readonly<Record<string, number>> = {
  // T-649: Claude's login gate, and passing account requests and `account_switched` on; the work lives in runtime/runtimeAccounts.ts.
  // T-737: a paused daemon tells the server what it drains for (`runner:drain`).
  // T-753: `runner:ready` names the Runs whose start is still being handled.
  // T-1055: background processes that ended, and the end of one's log when asked; both live in background/backgroundProcesses.ts.
  // T-1229: passes isolated panel frames (`task:review_material_request`, `panel:start`, `panel:stop`) and `live_panel_run_ids` to panels/panelRunner.ts.
  // T-1258: follows the main checkouts kept from Runs, and checks a settled worktree's repository; the work lives in workspaces/mainCheckouts.ts.
  // T-1462: says `steer`, hands a `steer` delivery to its Run and answers a refusal (`run:steer_refused`), and keeps a turn end that names steers apart on reconnect.
  "packages/daemon/src/daemon.ts": 967,
  // T-1462: `steer`, into the turn running now only, with its `steer_id` carried to the turn's accounts (runs/turnAccounts.ts).
  "packages/daemon/src/runs/runSession.ts": 811,
  // T-217: the kimi and dsh runtimes, and DeepSeek Harness told to upload no session log.
  // T-586: counts an input's parts where the transcript writes it, before it is cut (runs/contextParts.ts).
  // T-603: a transcript's tool entry keeps the MCP server the runtime named.
  // T-602: a session is given the MCP servers it was opened with, where the runtime takes them.
  // T-1138: a Run's runtime starts in a sandbox that keeps its signals in (#590); with T-1174's context popup (#589), each within 902 alone.
  // T-1180: which events are a session's own, and what they mean to Pier, moved to runtime/oarEvents.ts.
  // T-1229: wires `isolatedPanel` and `isolated_panel` catalog fields; isolation and verification live in runtime/oarIsolatedPanel.ts.
  // T-1454: Claude's model list is asked only once `claude auth status` does not say it is logged in nowhere (runtime/claudeLogin.ts).
  // T-1462: a session's `steer`, passed through only where OAR has one.
  "packages/daemon/src/runtime/oarAdapter.ts": 891,
  // T-217: setAgentRuntime, sharing moveAgent's locking and refusal of an agent at work.
  // T-239: `archived_at` in the owner's list of agents; archiving lives in actors/agentArchive.ts.
  // T-402: refusing the reserved handle `all`; what it means lives in shared protocol/mentions.ts.
  // T-737: a paused runner's `drain`, as its daemon last said.
  // T-747: The agent list includes saved portraits, including those of archived agents.
  "packages/server/src/admin.ts": 920,
  // T-228: `docs.folder` and the check on its shape; what a folder is lives in shared protocol/docs.ts.
  // T-239: `actors.archived_at` and the check that only an agent has one.
  // T-410: the `saved_messages` table; saving lives in server/src/saved/.
  // T-421: `read_states.sidebar_position` and its check; what a place means lives in shared protocol/sidebar.ts.
  // T-577: the `push_outcomes` table and its check; recording and reading live in server/src/push/outcomes.ts.
  // T-602: the `mcp_grants` and `mcp_calls` tables; granting and calling live in server/src/mcp/.
  // T-687: `read_states.later_until`/`later_seq`, their check and index; Later lives in server/src/inbox/later.ts.
  // T-748: the three columns of two-factor sign-in on actors, and their check.
  // T-750: a person's verified email address and the version of their email links, and their check.
  // T-848: shared Git bundles and the external key digest.
  // T-752: `actors.former_handles`, its check and index; what they mean lives in server/src/actors/handles.ts.
  // T-849: the lease of the primary of several servers (`server_leader`).
  // T-887: the GitHub webhook secret made on the Manage page (`github_webhook_secret`).
  // T-1027: the partial index of requests in messages; what they are lives in server/src/messages/ownerRequests.ts.
  // T-1076: `runs.retry_at`; what it means lives in server/src/runs/failures.ts.
  // T-1133: a picture's `attachments.width` and `height`; reading them lives in server/src/attachments/preview.ts.
  // T-1136: `obligations`, who owes whom a response; writing and settling them live in server/src/obligations/.
  // T-1229: `panels` and `panel_runs` tables and indexes; panel transactions and settlement live in server/src/panels/.
  // T-1259: the guide each delivery came with (`PendingDelivery.guides`); what it moves lives in server/src/docs/versionsShown.ts.
  // T-1305: `release_announcements` keeps other repositories' deployments, so it gets an id and a build key of its own.
  // T-1344: `conversations.github_repos`, the repositories a channel follows; reading and writing them live in server/src/tasks/repoPulls.ts.
  "packages/server/src/db/schema.ts": 1590,
  // T-217: a Run is started only on the runtime its agent has now.
  // T-239: no Run starts for an agent archived since its need was found.
  // T-263: imports timing for reconcile passes and detaches work queued by HTTP requests.
  // T-602: a delivery says which remote MCP servers its Run may call; which those are is worked out in mcp/grants.ts.
  // T-649: a switch's ending of the old account's waits in the frame queue, and turn ends that say they were on that account.
  // T-737: a paused runner says so (`runner_paused`) instead of passing for one gone away; keeps a paused runner's
  // `runner:drain` for its pause, and forgets it with the pause.
  // T-737: an upgrade's announcing and stopping of busy Task Runs, in its queue; the rules live in runs/upgradeInterrupt.ts.
  // T-752: run:start keys a renamed agent by its first handle, read with the agent under the Run's lock.
  // T-1012: a pass also checks in on open Tasks nothing would bring their agent back to (tasks/checkIn.ts).
  // T-1097: notices and the record of a message that wakes nobody leave out a reply passed to a Task (messages/passToTask.ts).
  // T-1229: `runner:welcome` includes `live_panel_run_ids` for daemons advertising `panel_run`.
  "packages/server/src/runs/orchestrator.ts": 1669,
  // T-649: the account frames in the unions, and `account_switched` on `run:turn_end`; they live in runtimeAccounts.ts.
  // T-737: `runner:drain` and `DRAIN_REPORT_FEATURE`.
  // T-752: `run:start.current_handle`, and what `agent_handle` keys on a runner.
  // T-874: `PrStatusDto.feedback`, and what a request says was said of it; the feedback itself lives in prFeedback.ts.
  // T-1055: what is said of background processes moved to background.ts.
  // T-1174: `run:logs.context`; the reading's type lives in usage.ts.
  // T-1229: panel frame unions, `PrStatusDto.base_ref`, and `RuntimeCatalogDto.isolated_panel`; panel frames live in panels.ts.
  // T-1462: `run:deliver` in `mode: "steer"`, `run:steer_refused`, `steered`/`steering` on `run:turn_end`, and `STEER_FEATURE`.
  "packages/shared/src/protocol/daemonFrames.ts": 846,
  "packages/web/src/manage/manageView.ts": 842,
  // T-247: the search page's mobile tab; the page lives in Search.tsx.
  // T-410: `saved` among the places a phone's "More" menu holds.
  // T-1274: the collaboration map went (T-251 had lit the Board tab for it), so the cap came down.
  "packages/web/src/sidebar.ts": 944,
  // T-212: the Doc's "Referenced in" (References.tsx).
  // T-627: its "Mentioned in N places" (the Map that list opened in went in T-1210).
  // T-721: the new comment moved to DocCommentComposer.tsx and DocSelectionComments.tsx, so the cap came down.
  // T-897: a New Task from the Doc (DocNewTask.tsx) is wired in with four lines.
  // T-928: the import of the avatar shown with a comment's author.
  // The comment a reader opened from its mark stays marked in the text and the pane (T-1127); the marking itself is in useCommentPassageMarks.ts.
  // T-1210: the Map went, so the cap came down.
  // T-1270: the masthead's line of facts moved to DocMastheadMeta.tsx, beside the new Changes view, so the cap came down.
  "packages/web/src/ui/DocPage.tsx": 1736,
  // T-217: an agent's Runtime choice in its edit form, and the note on what switching does.
  // T-212: a message menu's reference actions and their provider; the logic lives in References.tsx.
  "packages/web/src/ui/MessageList.tsx": 1979,
};

interface MeasuredSourceFile {
  readonly path: string;
  readonly lines: number;
}

function isTestSourcePath(path: string): boolean {
  return path.endsWith(".test.ts") || path.endsWith(".test.tsx");
}

function countLines(source: string): number {
  if (source === "") return 0;
  return source.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n").length;
}

function findSourceFileSizeViolations(
  files: readonly MeasuredSourceFile[],
  caps: Readonly<Record<string, number>> = GRANDFATHERED_MAX_LINES,
  defaultLimit: number = MAX_SOURCE_LINES,
): string[] {
  const violations: string[] = [];
  const byPath = new Map<string, number>();

  for (const file of files) {
    if (isTestSourcePath(file.path)) continue;
    byPath.set(file.path, file.lines);
    const limit = Object.hasOwn(caps, file.path) ? caps[file.path]! : defaultLimit;
    if (file.lines > limit) {
      violations.push(
        `${file.path}: ${file.lines} lines exceeds the ${limit}-line limit. Split the file so it stays within ${limit} lines, or raise its cap in GRANDFATHERED_MAX_LINES in tests/sourceFileSize.test.ts with a short comment explaining why.`,
      );
    }
  }

  for (const [path, cap] of Object.entries(caps)) {
    const actual = byPath.get(path);
    if (actual === undefined) {
      violations.push(
        `${path}: remove this stale entry from GRANDFATHERED_MAX_LINES in tests/sourceFileSize.test.ts because the file no longer exists.`,
      );
      continue;
    }
    if (actual <= defaultLimit) {
      violations.push(
        `${path}: ${actual} lines is now at or under ${defaultLimit}; remove this entry from GRANDFATHERED_MAX_LINES in tests/sourceFileSize.test.ts so the ${defaultLimit}-line limit applies.`,
      );
      continue;
    }
    if (cap <= defaultLimit) {
      violations.push(
        `${path}: cap ${cap} in GRANDFATHERED_MAX_LINES is not above ${defaultLimit}; remove this entry from tests/sourceFileSize.test.ts.`,
      );
    }
  }

  return violations;
}

describe("source file size guard", () => {
  it("keeps non-test source files within their line limits and removes stale grandfathered entries", () => {
    const paths = globSync(["packages/*/src/**/*.{ts,tsx}"], { cwd: root })
      .map((path) => path.replaceAll("\\", "/"))
      .filter((path) => !isTestSourcePath(path))
      .toSorted();

    expect(paths.length).toBeGreaterThan(0);

    const files: MeasuredSourceFile[] = paths.map((path) => ({
      path,
      lines: countLines(readFileSync(join(root, path), "utf8")),
    }));

    expect(findSourceFileSizeViolations(files)).toEqual([]);
  });

  it("reports files exceeding the default limit or a grandfathered cap with both paths out", () => {
    const violations = findSourceFileSizeViolations(
      [
        { path: "packages/web/src/alpha.ts", lines: 800 },
        { path: "packages/web/src/beta.ts", lines: 801 },
        { path: "packages/server/src/gamma.ts", lines: 950 },
        { path: "packages/server/src/delta.ts", lines: 951 },
        { path: "packages/server/src/delta.test.ts", lines: 1500 },
      ],
      {
        "packages/server/src/gamma.ts": 950,
        "packages/server/src/delta.ts": 950,
      },
    );

    expect(violations).toHaveLength(2);
    expect(violations[0]).toContain("packages/web/src/beta.ts: 801 lines exceeds the 800-line limit.");
    expect(violations[0]).toContain("Split the file");
    expect(violations[0]).toContain("GRANDFATHERED_MAX_LINES in tests/sourceFileSize.test.ts");
    expect(violations[1]).toContain("packages/server/src/delta.ts: 951 lines exceeds the 950-line limit.");
    expect(violations[1]).toContain("Split the file");
    expect(violations[1]).toContain("GRANDFATHERED_MAX_LINES in tests/sourceFileSize.test.ts");
  });

  it("reports grandfathered entries whose file shrank to 800 lines or disappeared", () => {
    const violations = findSourceFileSizeViolations(
      [
        { path: "packages/web/src/shrunk.ts", lines: 800 },
        { path: "packages/web/src/stillBig.ts", lines: 801 },
      ],
      {
        "packages/web/src/shrunk.ts": 940,
        "packages/web/src/removed.ts": 900,
        "packages/web/src/stillBig.ts": 800,
      },
    );

    expect(violations).toEqual([
      "packages/web/src/stillBig.ts: 801 lines exceeds the 800-line limit. Split the file so it stays within 800 lines, or raise its cap in GRANDFATHERED_MAX_LINES in tests/sourceFileSize.test.ts with a short comment explaining why.",
      "packages/web/src/shrunk.ts: 800 lines is now at or under 800; remove this entry from GRANDFATHERED_MAX_LINES in tests/sourceFileSize.test.ts so the 800-line limit applies.",
      "packages/web/src/removed.ts: remove this stale entry from GRANDFATHERED_MAX_LINES in tests/sourceFileSize.test.ts because the file no longer exists.",
      "packages/web/src/stillBig.ts: cap 800 in GRANDFATHERED_MAX_LINES is not above 800; remove this entry from tests/sourceFileSize.test.ts.",
    ]);
  });
});
