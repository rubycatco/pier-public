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
  "packages/daemon/src/daemon.ts": 878,
  // T-217: the kimi and dsh runtimes, and DeepSeek Harness told to upload no session log.
  "packages/daemon/src/runtime/oarAdapter.ts": 897,
  // T-217: setAgentRuntime, sharing moveAgent's locking and refusal of an agent at work.
  // T-239: `archived_at` in the owner's list of agents; archiving lives in actors/agentArchive.ts.
  "packages/server/src/admin.ts": 908,
  // T-228: `docs.folder` and the check on its shape; what a folder is lives in shared protocol/docs.ts.
  // T-239: `actors.archived_at` and the check that only an agent has one.
  "packages/server/src/db/schema.ts": 1189,
  "packages/server/src/docs/publicMarkdown.ts": 1261,
  "packages/server/src/docs/publicPreflight.ts": 956,
  "packages/server/src/docs/publicPreview.ts": 873,
  // T-255: lowered from 1138 when the Docs' routes moved to http/docsRoutes.ts; a new domain's routes go in a `serveX` of their own.
  // T-251: serveCollab and its import; the routes live in http/collabRoutes.ts.
  // T-263: installs the route-template middleware before authentication and the public routes.
  "packages/server/src/http/app.ts": 917,
  // T-217: a Run is started only on the runtime its agent has now.
  // T-239: no Run starts for an agent archived since its need was found.
  // T-263: imports timing for reconcile passes and detaches work queued by HTTP requests.
  "packages/server/src/runs/orchestrator.ts": 1549,
  // T-228: the Docs' request schemas moved to core/docs.ts.
  // T-217: `runtime` in the agent update body.
  // T-239: `archived=include` on GET /api/actors.
  // T-247: search's `sort`.
  // T-251: the two query schemas of the collaboration map.
  "packages/shared/src/core/index.ts": 924,
  "packages/shared/src/protocol/avatar.ts": 1309,
  // T-239: `archived_at` on an actor and an agent's details, and `not_woken_archived` on a sent message.
  // T-251: exporting protocol/collab.ts.
  "packages/shared/src/protocol/index.ts": 809,
  "packages/web/src/manage/manageView.ts": 848,
  // T-235: Agent DMs among the account menu's places.
  // T-247: the search page's mobile tab; the page lives in Search.tsx.
  // T-251: #/collab lights the Board tab.
  "packages/web/src/sidebar.ts": 979,
  "packages/web/src/ui/Activity.tsx": 834,
  "packages/web/src/ui/AgentDetails.tsx": 831,
  "packages/web/src/ui/AgentUsage.tsx": 822,
  // T-317: the card moved to ui/BoardCard.tsx; capped at what is left, plus header labels that fold to icons.
  "packages/web/src/ui/Board.tsx": 869,
  // T-212: passing `?m=<seq>` to the list and the open thread; the logic lives in focusMessage.ts.
  // T-235: another two's direct conversation shown read-only; the addressing lives in channelAddress.ts.
  // T-239: the other side of a direct message, for the composer to say it is archived.
  // T-250: a Task's page switched between its conversation and its Flow; the Flow lives in TaskFlow.tsx.
  "packages/web/src/ui/Conversation.tsx": 967,
  // T-212: the Doc's "Referenced in" (References.tsx).
  "packages/web/src/ui/DocPage.tsx": 1927,
  "packages/web/src/ui/DocPublicPreview.tsx": 850,
  // T-217: an agent's Runtime choice in its edit form, and the note on what switching does.
  // T-239: archived agents listed apart, and Archive… in the edit form; both live in ManageAgentArchive.tsx.
  "packages/web/src/ui/ManageAgents.tsx": 973,
  "packages/web/src/ui/ManageComputers.tsx": 1084,
  "packages/web/src/ui/ManageUsage.tsx": 1176,
  // T-212: a message menu's reference actions and their provider; the logic lives in References.tsx.
  "packages/web/src/ui/MessageList.tsx": 1979,
  "packages/web/src/ui/Runs.tsx": 956,
  // T-239: an archived agent's direct message left out of the sidebar.
  // T-247: the Search entry beside Board and Docs.
  "packages/web/src/ui/Sidebar.tsx": 850,
  // T-212: the Task's "Referenced in" (References.tsx).
  // T-239: an archived agent is no choice of whom to give the Task to.
  "packages/web/src/ui/TaskPanel.tsx": 815,
  // T-212: passing `?m=<seq>` to the conversation.
  // T-235: the Agent DMs page (AgentDms.tsx).
  // T-247: the search page (Search.tsx).
  // T-250: passing `?v=flow` to a Task's page.
  // T-251: the #/collab page; it lives in ui/Collab.tsx.
  "packages/web/src/ui/Workspace.tsx": 843,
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
