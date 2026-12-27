import { describe, expect, it } from "vitest";

import type { ConversationDto, DocDto, InboxEntry } from "@pier/shared/protocol";

import {
  arrangeDocsIndex,
  buildDocFolderTree,
  checkDocFolderInput,
  DEFAULT_DOC_INDEX_FILTER,
  docFolderCrumbs,
  docFolderTreeHas,
  flattenDocFolderTree,
  knownDocFolders,
  openDocFolders,
  matchesDocFolder,
  mergeDocLists,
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

function makeInboxEntry(ref: string, unread: number, options: { mentioned?: boolean; needsMe?: boolean; first?: number } = {}): InboxEntry {
  return {
    conversation: { id: `conv-${ref}`, kind: "doc", name: null, target: ref },
    unread,
    unread_capped: false,
    mentioned: options.mentioned === true,
    needs_me: options.needsMe === true,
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
            ...(options.first === undefined ? {} : { for_me: { number: options.first, author: "keel", text: "Only on staging.", count: 1 } }),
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
    ["D-2", makeInboxEntry("D-2", 2, { mentioned: true, needsMe: true })],
    ["D-3", makeInboxEntry("D-3", 1, { mentioned: true })],
  ]);

  it("opens a row at the first unread comment for the reader, and at the top when only its text or its Discussion has news (T-2172)", () => {
    const { mainRows } = arrangeDocsIndex({
      docs: [d4, d3],
      inboxByRef: new Map([["D-3", makeInboxEntry("D-3", 2, { needsMe: true, first: 12 })], ["D-4", makeInboxEntry("D-4", 1, { needsMe: false })]]),
      draftRefs: new Set(),
      filter: DEFAULT_DOC_INDEX_FILTER,
    });
    expect(mainRows.map((row) => row.href)).toEqual(["#/d/D-4", "#/d/D-3?comment=12"]);
  });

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
    // A comment on what the reader wrote, which names nobody, is only unread.
    expect(arranged.mainRows[1]).toMatchObject({ needsMe: false, hasUnread: true, unread: { count: 1, mentioned: false } });
    expect(arranged.mainRows[1]?.isPrivateHome).toBe(true);
    expect(
      describeDocsIndexSummary({
        totalDocs: docs.length,
        counts: arranged.counts,
        totalVisible: arranged.totalVisible,
        filter: DEFAULT_DOC_INDEX_FILTER,
      }),
    ).toBe("");
    // The status tab counts its own Docs; the header adds a count once something else narrows the list.
    expect(
      describeDocsIndexSummary({
        totalDocs: docs.length,
        counts: arranged.counts,
        totalVisible: arranged.counts.settled,
        filter: { ...DEFAULT_DOC_INDEX_FILTER, status: "settled" },
      }),
    ).toBe("");
    expect(
      describeDocsIndexSummary({
        totalDocs: docs.length,
        counts: arranged.counts,
        totalVisible: 1,
        filter: { ...DEFAULT_DOC_INDEX_FILTER, query: "guide" },
      }),
    ).toBe("1 Doc");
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

describe("Doc folders", () => {
  const generalChannel: ConversationDto = { id: "conv-general", kind: "channel", name: "general", target: "#general" };
  const docs = [
    makeDoc({ ref: "D-42", title: "Folders", folder: "pier/design" }),
    makeDoc({ ref: "D-43", title: "Release notes", folder: "pier/release" }),
    makeDoc({ ref: "D-44", title: "Not pier", folder: "pierx" }),
    makeDoc({ ref: "D-8", title: "Old design", folder: "pier/design", status: "archived" }),
    makeDoc({ ref: "D-2", title: "Guide" }),
    makeDoc({ ref: "D-50", title: "General plan", folder: "plans", home: generalChannel }),
  ];

  it("selects a folder with those under it, not one that only starts with the same letters", () => {
    expect(matchesDocFolder("pier/release", "pier")).toBe(true);
    expect(matchesDocFolder("pier", "pier")).toBe(true);
    expect(matchesDocFolder("pierx", "pier")).toBe(false);
    expect(matchesDocFolder(null, "pier")).toBe(false);
    expect(matchesDocFolder(null, null)).toBe(true);
    expect(matchesDocFolder(undefined, null)).toBe(true);
    expect(matchesDocFolder("pier", null)).toBe(false);
    expect(matchesDocFolder("pier", undefined)).toBe(true);
  });

  it("counts each folder with what is under it, for the Home and status shown only", () => {
    const tree = buildDocFolderTree(docs, { home: "all", status: "active" });
    expect(tree.total).toBe(5);
    expect(tree.unfiled).toBe(1);
    expect(tree.nodes.map((node) => [node.path, node.count])).toEqual([
      ["pier", 2],
      ["pierx", 1],
      ["plans", 1],
    ]);
    expect(tree.nodes[0]?.children.map((node) => [node.path, node.name, node.count])).toEqual([
      ["pier/design", "design", 1],
      ["pier/release", "release", 1],
    ]);

    // Archived: only the folder that holds an archived Doc, and no Unfiled.
    const archived = buildDocFolderTree(docs, { home: "all", status: "archived" });
    expect(flattenDocFolderTree(archived).map((option) => [option.path, option.depth, option.count])).toEqual([
      ["pier", 0, 1],
      ["pier/design", 1, 1],
    ]);
    expect(archived.unfiled).toBe(0);

    // Another Home: folders of Docs elsewhere are not there.
    const general = buildDocFolderTree(docs, { home: docHomeFilterKey(generalChannel), status: "active" });
    expect(general.nodes.map((node) => node.path)).toEqual(["plans"]);
    expect(docFolderTreeHas(general, "pier")).toBe(false);
    expect(docFolderTreeHas(general, "plans")).toBe(true);
    expect(docFolderTreeHas(buildDocFolderTree(docs, { home: "all", status: "active" }), "pier/release")).toBe(true);
    expect(docFolderTreeHas(buildDocFolderTree(docs, { home: "all", status: "active" }), "pier/rel")).toBe(false);
  });

  it("narrows the list by folder, and counts the status tabs inside it", () => {
    const arranged = arrangeDocsIndex({
      docs,
      inboxByRef: new Map(),
      filter: { ...DEFAULT_DOC_INDEX_FILTER, folder: "pier" },
    });
    expect(arranged.visibleRefs.toSorted()).toEqual(["D-42", "D-43"]);
    expect(arranged.counts.archived).toBe(1);
    expect(hasNarrowingDocIndexFilter({ ...DEFAULT_DOC_INDEX_FILTER, folder: null })).toBe(true);

    const unfiled = arrangeDocsIndex({ docs, inboxByRef: new Map(), filter: { ...DEFAULT_DOC_INDEX_FILTER, folder: null } });
    expect(unfiled.visibleRefs).toEqual(["D-2"]);
  });

  it("offers a way out of a folder that shows nothing, keeping the other filters", () => {
    const filter: DocIndexFilter = { ...DEFAULT_DOC_INDEX_FILTER, folder: "pier/release", home: "home:conv-general" };
    const counts = arrangeDocsIndex({ docs, inboxByRef: new Map(), filter }).counts;
    expect(describeEmptyDocsFilter({ filter, counts })).toEqual({
      message: "No active Docs in pier/release.",
      action: "all_folders",
      actionLabel: "All Docs",
    });
    expect(describeEmptyDocsFilter({ filter: { ...filter, folder: null, query: "x" }, counts }).message).toBe(
      "No active Docs with no folder match “x”.",
    );
  });

  it("opens the selected folder and those above it, never closing one the reader opened", () => {
    expect([...openDocFolders(new Map(), undefined)]).toEqual([]);
    expect([...openDocFolders(new Map(), "pier/release")].toSorted()).toEqual(["pier", "pier/release"]);
    // Opened pier from All Docs, then selected its child: pier stays open (Codex on PR #220).
    expect([...openDocFolders(new Map([["pier", true]]), "pier/release")].toSorted()).toEqual(["pier", "pier/release"]);
    // Closed on purpose: stays closed while selected under it.
    expect([...openDocFolders(new Map([["pier", false]]), "pier/release")]).toEqual(["pier/release"]);
    expect([...openDocFolders(new Map([["pier/ops", true]]), null)]).toEqual(["pier/ops"]);
  });

  it("starts a small tree with every folder open, and keeps a folder the reader closed closed", () => {
    const tree = buildDocFolderTree(docs, { home: "all", status: "active" });
    const all = [...openDocFolders(new Map(), undefined, tree)];
    expect(all).toContain("pier");
    expect([...openDocFolders(new Map([["pier", false]]), undefined, tree)]).not.toContain("pier");
    const many = buildDocFolderTree(
      Array.from({ length: 13 }, (_, index) => ({ ...docs[0]!, id: `many-${index}`, folder: `f${index}` })),
      { home: "all", status: "active" },
    );
    expect([...openDocFolders(new Map(), undefined, many)]).toEqual([]);
  });

  it("suggests every folder and those above them, and makes breadcrumbs", () => {
    expect(knownDocFolders(docs)).toEqual(["pier", "pier/design", "pier/release", "pierx", "plans"]);
    expect(docFolderCrumbs("pier/release")).toEqual([
      { name: "pier", path: "pier" },
      { name: "release", path: "pier/release" },
    ]);
  });

  it("says what a typed folder is stored as, or why it is refused", () => {
    expect(checkDocFolderInput("")).toEqual({ ok: true, folder: null, savedAs: undefined });
    expect(checkDocFolderInput("pier/release")).toEqual({ ok: true, folder: "pier/release", savedAs: undefined });
    expect(checkDocFolderInput(" Pier/ Release/ ")).toEqual({ ok: true, folder: "pier/release", savedAs: "pier/release" });
    expect(checkDocFolderInput("pier/../x")).toEqual({ ok: false, reason: "A folder has no . or .. in it." });
  });

  it("keeps a chosen Home that the list no longer has Docs of, instead of falling back to all", () => {
    const oldHome: ConversationDto = { id: "conv-old", kind: "channel", name: "attic", target: "#attic" };
    const filter: DocIndexFilter = { ...DEFAULT_DOC_INDEX_FILTER, home: docHomeFilterKey(oldHome) };
    const without = arrangeDocsIndex({ docs, inboxByRef: new Map(), filter });
    expect(without.homeOptions.some((option) => option.value === filter.home)).toBe(false);
    expect(without.totalVisible).toBe(docs.filter((doc) => doc.status !== "archived").length);

    const kept = arrangeDocsIndex({ docs, inboxByRef: new Map(), filter, keptHome: oldHome });
    expect(kept.homeOptions).toContainEqual({ value: filter.home, label: "#attic" });
    expect(kept.totalVisible).toBe(0);
    // A kept Home other than the chosen one adds nothing.
    const other = arrangeDocsIndex({ docs, inboxByRef: new Map(), filter: DEFAULT_DOC_INDEX_FILTER, keptHome: oldHome });
    expect(other.homeOptions.some((option) => option.value === docHomeFilterKey(oldHome))).toBe(false);
  });

  it("puts in the Docs a folder query found, by id, its copy winning", () => {
    const old = makeDoc({ ref: "D-3", title: "Old release", folder: "pier/release" });
    const fresher = { ...docs[1]!, title: "Release notes, moved" };
    const merged = mergeDocLists(docs, [old, fresher]);
    expect(merged).toHaveLength(docs.length + 1);
    expect(merged.find((doc) => doc.ref === "D-43")?.title).toBe("Release notes, moved");
    expect(mergeDocLists(docs, undefined)).toBe(docs);
  });
});
