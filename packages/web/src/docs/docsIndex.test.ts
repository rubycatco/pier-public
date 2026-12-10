import { describe, expect, it } from "vitest";

import type { ConversationDto, DocDto, InboxEntry } from "@pier/shared/protocol";

import {
  arrangeDocsIndex,
  DEFAULT_DOC_INDEX_FILTER,
  describeDocsIndexSummary,
  describeEmptyDocsFilter,
  docHomeFilterKey,
  docStepForKey,
  hasNarrowingDocIndexFilter,
  matchesDocQuery,
  stepDocRef,
  type DocIndexFilter,
} from "./docsIndex.ts";

const devChannel: ConversationDto = {
  id: "conv-dev",
  kind: "channel",
  name: "dev",
  target: "#dev",
};

const privateChannel: ConversationDto = {
  id: "conv-secret",
  kind: "private",
  name: "ops",
  target: "#ops",
};

function makeDoc(overrides: Partial<DocDto> & { readonly ref: string; readonly title: string }): DocDto {
  return {
    id: `id-${overrides.ref}`,
    status: "working",
    version: 1,
    settled_version: null,
    open_comments: 0,
    created_by: "marlow",
    home: devChannel,
    conversation_id: `conv-${overrides.ref}`,
    pinned_at: null,
    created_at: "2026-12-07T01:00:00Z",
    updated_at: "2026-12-07T01:00:00Z",
    ...overrides,
  };
}

function makeInboxEntry(ref: string, unread: number, options: { mentioned?: boolean; needsMe?: boolean } = {}): InboxEntry {
  return {
    conversation: { id: `conv-${ref}`, kind: "doc", name: null, target: ref },
    unread,
    unread_capped: false,
    mentioned: options.mentioned === true,
    last_chat_at: "2026-12-08T10:00:00Z",
    ...(options.needsMe === undefined
      ? {}
      : {
          doc: {
            title: ref,
            status: "working",
            version: 1,
            open_comments: 1,
            needs_me: options.needsMe,
          },
        }),
  };
}

describe("Docs index filtering, grouping, sorting, and keyboard stepping", () => {
  const d1 = makeDoc({
    ref: "D-1",
    title: "Pier Architecture Spec",
    status: "settled",
    version: 8,
    settled_version: 8,
    home: null,
    pinned_at: "2026-12-06T09:00:00Z",
    updated_at: "2026-12-07T12:00:00Z",
  });
  const d2 = makeDoc({
    ref: "D-2",
    title: "在这台机器上改 Pier 自己：须知",
    status: "working",
    version: 26,
    created_by: "tibo",
    home: devChannel,
    pinned_at: "2026-12-06T08:00:00Z",
    updated_at: "2026-12-08T14:00:00Z",
  });
  const d3 = makeDoc({
    ref: "D-3",
    title: "Private Ops Runbook",
    status: "working",
    version: 3,
    open_comments: 2,
    created_by: "max",
    home: privateChannel,
    updated_at: "2026-12-08T11:00:00Z",
  });
  const d4 = makeDoc({
    ref: "D-4",
    title: "Release Log",
    status: "settled",
    version: 12,
    settled_version: 12,
    created_by: "pick",
    home: devChannel,
    updated_at: "2026-12-08T13:30:00Z",
  });
  const d5 = makeDoc({
    ref: "D-5",
    title: "Retired Draft Experiment",
    status: "archived",
    version: 2,
    home: devChannel,
    // Even if a stale pin timestamp arrived, archived Docs are never treated as pinned.
    pinned_at: "2026-12-05T00:00:00Z",
    updated_at: "2026-12-08T15:00:00Z",
  });

  const docs = [d5, d4, d3, d2, d1];
  const inbox = new Map<string, InboxEntry>([
    ["D-2", makeInboxEntry("D-2", 2, { mentioned: true })],
    ["D-3", makeInboxEntry("D-3", 0, { needsMe: true })],
  ]);

  it("hides archived Docs by default, places pinned Docs in pinned_at order at the top, and sorts main rows by updated_at", () => {
    const arranged = arrangeDocsIndex({
      docs,
      inboxByRef: inbox,
      draftRefs: new Set(["D-4"]),
      filter: DEFAULT_DOC_INDEX_FILTER,
    });

    expect(arranged.counts).toEqual({
      active: 4,
      working: 2,
      settled: 2,
      archived: 1,
      unreadInStatus: 2,
      unreadArchived: 0,
      totalArchived: 1,
    });
    // D-2 was pinned at 08:00, D-1 at 09:00 -> matches sidebar Pinned order without duplicating rows in mainRows.
    expect(arranged.pinnedRows.map((row) => row.doc.ref)).toEqual(["D-2", "D-1"]);
    // Remaining active Docs: D-4 (updated 13:30) before D-3 (updated 11:00).
    expect(arranged.mainRows.map((row) => row.doc.ref)).toEqual(["D-4", "D-3"]);
    expect(arranged.visibleRefs).toEqual(["D-2", "D-1", "D-4", "D-3"]);

    expect(arranged.mainRows[0]?.hasDraft).toBe(true);
    expect(arranged.pinnedRows[0]?.unread).toEqual({ count: 2, capped: false, mentioned: true });
    expect(arranged.mainRows[1]?.needsMe).toBe(true);
    expect(arranged.mainRows[1]?.isPrivateHome).toBe(true);
    expect(
      describeDocsIndexSummary({
        totalDocs: docs.length,
        counts: arranged.counts,
        totalVisible: arranged.totalVisible,
        filter: DEFAULT_DOC_INDEX_FILTER,
      }),
    ).toBe("4 active");
  });

  it("switches between Recently updated and Newest sorting, status pills, unread filter, and immutable Home channel IDs", () => {
    const newest = arrangeDocsIndex({
      docs,
      inboxByRef: inbox,
      filter: { ...DEFAULT_DOC_INDEX_FILTER, sort: "newest" },
    });
    expect(hasNarrowingDocIndexFilter({ ...DEFAULT_DOC_INDEX_FILTER, sort: "newest" })).toBe(false);
    expect(newest.mainRows.map((row) => row.doc.ref)).toEqual(["D-4", "D-3"]);

    const unreadOnly = arrangeDocsIndex({
      docs,
      inboxByRef: inbox,
      filter: { ...DEFAULT_DOC_INDEX_FILTER, unreadOnly: true },
    });
    expect(unreadOnly.visibleRefs).toEqual(["D-2", "D-3"]);

    const archivedOnly = arrangeDocsIndex({
      docs,
      inboxByRef: inbox,
      filter: { ...DEFAULT_DOC_INDEX_FILTER, status: "archived" },
    });
    expect(archivedOnly.pinnedRows).toEqual([]);
    expect(archivedOnly.mainRows.map((row) => row.doc.ref)).toEqual(["D-5"]);

    // Channel rename changes `name` and `target` while keeping `id`: active Home filter stays matched.
    const renamedPrivate: ConversationDto = { ...privateChannel, name: "security", target: "#security" };
    const afterRename = docs.map((doc) => (doc.ref === "D-3" ? { ...doc, home: renamedPrivate } : doc));
    const filteredByHome = arrangeDocsIndex({
      docs: afterRename,
      inboxByRef: inbox,
      filter: { ...DEFAULT_DOC_INDEX_FILTER, home: docHomeFilterKey(privateChannel) },
    });
    expect(filteredByHome.visibleRefs).toEqual(["D-3"]);
    expect(filteredByHome.homeOptions).toEqual([
      { value: "all", label: "All channels" },
      { value: "everyone", label: "Everyone" },
      { value: "home:conv-dev", label: "#dev" },
      { value: "home:conv-secret", label: "#security (private)" },
    ]);
  });

  it("matches multi-token search across Doc ref, number, title, Home channel, and @creator", () => {
    expect(matchesDocQuery(d2, "d-2")).toBe(true);
    expect(matchesDocQuery(d2, "2 须知")).toBe(true);
    expect(matchesDocQuery(d2, "#dev @tibo")).toBe(true);
    expect(matchesDocQuery(d1, "everyone settled")).toBe(true);
    expect(matchesDocQuery(d3, "ops max")).toBe(true);
    expect(matchesDocQuery(d3, "ops marlow")).toBe(false);
  });

  it("explains empty filter results and points to archived Docs when active Docs are empty", () => {
    const queryHitsArchived: DocIndexFilter = { ...DEFAULT_DOC_INDEX_FILTER, query: "Retired" };
    const arrangedArchivedHit = arrangeDocsIndex({ docs, inboxByRef: inbox, filter: queryHitsArchived });
    expect(arrangedArchivedHit.totalVisible).toBe(0);
    expect(describeEmptyDocsFilter({ filter: queryHitsArchived, counts: arrangedArchivedHit.counts })).toEqual({
      message: "No active Docs match “Retired” (1 archived Doc matches).",
      action: "show_archived",
      actionLabel: "Search archived Docs",
    });

    const onlyArchivedWorkspace = arrangeDocsIndex({
      docs: [d5],
      inboxByRef: new Map(),
      filter: DEFAULT_DOC_INDEX_FILTER,
    });
    expect(describeEmptyDocsFilter({ filter: DEFAULT_DOC_INDEX_FILTER, counts: onlyArchivedWorkspace.counts })).toEqual({
      message: "No active Docs right now. 1 archived Doc is kept for the record.",
      action: "show_archived",
      actionLabel: "Show archived Docs",
    });

    const unreadInArchivedOnly = arrangeDocsIndex({
      docs: [d1, d5],
      inboxByRef: new Map([["D-5", makeInboxEntry("D-5", 1)]]),
      filter: { ...DEFAULT_DOC_INDEX_FILTER, unreadOnly: true },
    });
    expect(describeEmptyDocsFilter({ filter: { ...DEFAULT_DOC_INDEX_FILTER, unreadOnly: true }, counts: unreadInArchivedOnly.counts })).toEqual({
      message: "No unread active Docs (1 archived Doc has unread activity).",
      action: "show_archived",
      actionLabel: "Show archived Docs",
    });
    expect(
      describeEmptyDocsFilter({
        filter: { ...DEFAULT_DOC_INDEX_FILTER, unreadOnly: true },
        counts: onlyArchivedWorkspace.counts,
        serverHasUnreadDocs: true,
      }),
    ).toEqual({
      message: "No unread Docs match this filter.",
      action: "reset",
      actionLabel: "Show all active Docs",
    });
  });

  it("steps j/k and ArrowUp/ArrowDown focus across visible Doc refs and clamps at boundaries", () => {
    expect([docStepForKey("j"), docStepForKey("ArrowDown"), docStepForKey("k"), docStepForKey("ArrowUp"), docStepForKey("x")]).toEqual([
      1,
      1,
      -1,
      -1,
      undefined,
    ]);
    const refs = ["D-2", "D-1", "D-4"];
    expect(stepDocRef(refs, undefined, 1)).toBe("D-2");
    expect(stepDocRef(refs, undefined, -1)).toBe("D-4");
    expect(stepDocRef(refs, "D-2", 1)).toBe("D-1");
    expect(stepDocRef(refs, "D-4", 1)).toBe("D-4");
    expect(stepDocRef(refs, "D-2", -1)).toBe("D-2");
    expect(stepDocRef([], "D-2", 1)).toBeUndefined();
  });
});
