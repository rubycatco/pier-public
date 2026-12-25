import { QueryClient, QueryObserver, type QueryKey } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { DocContentResponse, DocDto, DocsResponse } from "@pier/shared/protocol";

import type { Api } from "../api/client.ts";
import {
  applyDocPinSettled,
  applyPinnedDocOverrides,
  cachedDocListTitle,
  docQueryStaleAfter,
  getServerDocPinnedAt,
  PINNED_DOCS_QUERY_KEY,
} from "./docQueries.ts";
import type { ChangeEvent } from "./eventSocket.ts";
import { createLiveSyncController, LIVE_SYNC_BATCH_MS } from "./useLiveSync.ts";

const watching: (() => void)[] = [];

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  for (const stop of watching.splice(0)) stop();
  vi.useRealTimers();
});

/** Nine Docs whose text the page holds, as it does for each Doc opened in a pane (T-339:263). */
const HELD = Array.from({ length: 9 }, (_, index) => `D-${index + 1}`);
const text = (ref: string): QueryKey => ["docs", "one", ref];

/** The page with those Docs held, the Docs list, and D-1's comments open: what each event makes it fetch. */
async function pageHoldingDocs() {
  const fetched: string[] = [];
  const queries = new QueryClient();
  const keys: QueryKey[] = [...HELD.map(text), ["docs", "list"], ["docs", "comments", "D-1", "seen"]];
  for (const queryKey of keys) {
    const observer = new QueryObserver(queries, {
      queryKey,
      queryFn: () => {
        fetched.push(queryKey.join("/"));
        return Promise.resolve({});
      },
      staleTime: 5_000,
      retry: false,
    });
    watching.push(observer.subscribe(() => undefined));
  }
  await vi.advanceTimersByTimeAsync(0);
  fetched.length = 0;
  const sync = createLiveSyncController({
    api: {} as Api,
    queries,
    onUnauthenticated: () => {
      throw new Error("unexpected sign-out");
    },
  });
  /** Applies the events as one batch and returns what it fetched. */
  const batch = async (...events: ChangeEvent[]): Promise<string[]> => {
    fetched.length = 0;
    for (const event of events) sync.apply(event);
    await vi.advanceTimersByTimeAsync(LIVE_SYNC_BATCH_MS + 1);
    await vi.advanceTimersByTimeAsync(0);
    return fetched.toSorted();
  };
  return { sync, batch };
}

const docUpdated = (doc_ref?: string): ChangeEvent => (doc_ref === undefined ? { type: "doc:updated" } : { type: "doc:updated", doc_ref });
const texts = (fetched: readonly string[]) => fetched.filter((key) => key.startsWith("docs/one/"));

describe("a Doc's change on a page holding several Docs", () => {
  it("asks again for no held Doc's text when other Docs change, in two batches", async () => {
    const { sync, batch } = await pageHoldingDocs();

    const first = await batch(docUpdated("D-20"), docUpdated("D-21"));
    const second = await batch(docUpdated("D-22"));

    // Before T-700: nine in each batch, eighteen in all.
    expect(texts([...first, ...second])).toEqual([]);
    expect(first).toEqual(["docs/list"]);
    expect(second).toEqual(["docs/list"]);
    sync.dispose();
  });

  it("asks again for the held Doc that changed, and only it", async () => {
    const { sync, batch } = await pageHoldingDocs();

    expect(await batch(docUpdated("D-3"))).toEqual(["docs/list", "docs/one/D-3"]);
    // D-1's comments are open too: they are asked again with its text.
    expect(await batch(docUpdated("D-1"))).toEqual(["docs/comments/D-1/seen", "docs/list", "docs/one/D-1"]);
    sync.dispose();
  });

  it("keeps each Doc a batch names, which would otherwise take one another's place", async () => {
    const { sync, batch } = await pageHoldingDocs();

    expect(texts(await batch(docUpdated("D-3"), docUpdated("D-20"), docUpdated("D-5")))).toEqual(["docs/one/D-3", "docs/one/D-5"]);
    sync.dispose();
  });

  it("asks again for every Doc when the event names none", async () => {
    const { sync, batch } = await pageHoldingDocs();

    const fetched = await batch(docUpdated());

    expect(texts(fetched)).toHaveLength(9);
    expect(fetched).toContain("docs/comments/D-1/seen");
    sync.dispose();
  });
});

describe("which Doc queries a Doc's change makes stale", () => {
  it.each([
    [["docs", "list"], true],
    [PINNED_DOCS_QUERY_KEY, true],
    [["docs", "list", "folder", "pier", undefined, "open"], true],
    [["docs", "one", "D-12"], true],
    [["docs", "one", "d-12"], true],
    [["docs", "one", "D-120"], false],
    [["docs", "comments", "D-12", "peek"], true],
    [["docs", "comments", "D-7", "peek"], false],
    [["docs", "something-new", "D-7"], true],
    [["tasks", "one", "D-12"], false],
  ])("%j: %s for D-12", (queryKey, stale) => {
    expect(docQueryStaleAfter({ queryKey }, "D-12")).toBe(stale);
  });
});

function sampleDoc(overrides: Partial<DocDto> = {}): DocDto {
  return {
    id: "doc-1",
    ref: "D-1",
    title: "Plan",
    status: "working",
    folder: null,
    version: 1,
    settled_version: null,
    open_comments: 0,
    pinned_at: null,
    sidebar_position: null,
    created_by: "ada",
    home: null,
    conversation_id: "conv-doc-1",
    created_at: "2026-12-20T00:00:00.000Z",
    updated_at: "2026-12-20T00:00:00.000Z",
    ...overrides,
  };
}

describe("pinned Doc cache helpers (T-1747)", () => {
  it("picks the freshest server pinned_at across pinned, full list, and single-Doc queries", () => {
    const queries = new QueryClient();
    const doc = sampleDoc({ pinned_at: "2026-12-20T01:00:00.000Z" });
    queries.setQueryData<DocsResponse>(["docs", "list"], { docs: [doc] }, { updatedAt: 100 });
    // Newer pinned list without `doc` means another device unpinned it.
    queries.setQueryData<DocsResponse>(PINNED_DOCS_QUERY_KEY, { docs: [] }, { updatedAt: 200 });
    expect(getServerDocPinnedAt(queries, doc.conversation_id)).toBeNull();

    // Newer single-Doc fetch with a fresh pin wins over older pinned list.
    queries.setQueryData<DocContentResponse>(
      ["docs", "one", "D-1"],
      { doc: { ...doc, pinned_at: "2026-12-20T02:00:00.000Z" }, content: "# Plan", blocks: [], has_discussion: false },
      { updatedAt: 300 },
    );
    expect(getServerDocPinnedAt(queries, doc.conversation_id)).toBe("2026-12-20T02:00:00.000Z");
  });

  it("applies optimistic pins from lookupDoc and optimistic unpins onto pinnedDocs", () => {
    const pinned = sampleDoc({ id: "doc-1", ref: "D-1", conversation_id: "c-1", pinned_at: "2026-12-20T01:00:00.000Z" });
    const other = sampleDoc({ id: "doc-2", ref: "D-2", conversation_id: "c-2", pinned_at: null });
    const overrides = new Map<string, string | null>([
      ["c-1", null],
      ["c-2", "2026-12-20T03:00:00.000Z"],
    ]);

    const result = applyPinnedDocOverrides([pinned], overrides, (id) => (id === "c-2" ? other : undefined));
    expect(result.map((entry) => [entry.ref, entry.pinned_at])).toEqual([
      ["D-1", null],
      ["D-2", "2026-12-20T03:00:00.000Z"],
    ]);
  });

  it("updates pinned, full, folder, and single-Doc caches on settle without dropping status_line from full list", () => {
    const queries = new QueryClient();
    const docWithStatus = sampleDoc({ status_line: "Ready to ship", pinned_at: null });
    const docWithoutStatus = sampleDoc({ pinned_at: null });
    queries.setQueryData<DocsResponse>(["docs", "list"], { docs: [docWithStatus] });
    queries.setQueryData<DocsResponse>(["docs", "list", "folder", "pier", undefined, "active"], { docs: [docWithoutStatus] });
    queries.setQueryData<DocsResponse>(PINNED_DOCS_QUERY_KEY, { docs: [] });
    queries.setQueryData<DocContentResponse>(["docs", "one", "D-1"], {
      doc: docWithoutStatus,
      content: "# Plan",
      blocks: [],
      has_discussion: false,
    });

    const pinnedAt = "2026-12-20T04:00:00.000Z";
    expect(applyDocPinSettled(queries, docWithStatus.conversation_id, pinnedAt)).toBe(false);
    expect(queries.getQueryData<DocsResponse>(PINNED_DOCS_QUERY_KEY)?.docs.map((entry) => [entry.ref, entry.pinned_at])).toEqual([
      ["D-1", pinnedAt],
    ]);
    expect(queries.getQueryData<DocsResponse>(["docs", "list"])?.docs[0]).toMatchObject({
      ref: "D-1",
      pinned_at: pinnedAt,
      status_line: "Ready to ship",
    });
    expect(queries.getQueryData<DocsResponse>(["docs", "list", "folder", "pier", undefined, "active"])?.docs[0]?.pinned_at).toBe(pinnedAt);
    expect(queries.getQueryData<DocContentResponse>(["docs", "one", "D-1"])?.doc.pinned_at).toBe(pinnedAt);

    expect(applyDocPinSettled(queries, docWithStatus.conversation_id, null)).toBe(false);
    expect(queries.getQueryData<DocsResponse>(PINNED_DOCS_QUERY_KEY)?.docs).toEqual([]);
    expect(queries.getQueryData<DocsResponse>(["docs", "list"])?.docs[0]).toMatchObject({
      ref: "D-1",
      pinned_at: null,
      status_line: "Ready to ship",
    });
    expect(queries.getQueryData<DocContentResponse>(["docs", "one", "D-1"])?.doc.pinned_at).toBeNull();
  });

  it("preserves existing invalidation marks and timestamps when settling a pin", async () => {
    const queries = new QueryClient();
    const doc = sampleDoc({ ref: "D-5", conversation_id: "conv-5", pinned_at: null });
    const other = sampleDoc({ id: "doc-6", ref: "D-6", title: "Old title", conversation_id: "conv-6", pinned_at: null });
    queries.setQueryData<DocsResponse>(["docs", "list"], { docs: [doc, other] }, { updatedAt: 100 });
    queries.setQueryData<DocsResponse>(PINNED_DOCS_QUERY_KEY, { docs: [] }, { updatedAt: 100 });
    await queries.invalidateQueries({ queryKey: ["docs", "list"], exact: true, refetchType: "none" });

    expect(applyDocPinSettled(queries, "conv-5", "2026-12-20T05:00:00.000Z")).toBe(false);
    const fullList = queries.getQueryCache().find<DocsResponse>({ queryKey: ["docs", "list"], exact: true });
    expect(fullList?.state.isInvalidated).toBe(true);
    expect(fullList?.state.dataUpdatedAt).toBe(100);
    expect(fullList?.state.data?.docs[0]?.pinned_at).toBe("2026-12-20T05:00:00.000Z");
    expect(cachedDocListTitle(queries, "D-6")).toEqual({ title: "Old title", updatedAt: 100, fresh: false });
  });

  it("asks to refresh pinned Docs when pinning a Doc not present in any cache", () => {
    const queries = new QueryClient();
    queries.setQueryData<DocsResponse>(PINNED_DOCS_QUERY_KEY, { docs: [] });
    expect(applyDocPinSettled(queries, "unknown-conv", "2026-12-20T04:00:00.000Z")).toBe(true);
  });

  it("reads cached Doc titles with freshness so invalidated inactive lists trigger a single-Doc refresh", async () => {
    const queries = new QueryClient();
    queries.setQueryData<DocsResponse>(["docs", "list"], { docs: [sampleDoc({ ref: "D-7", title: "Old title" })] }, { updatedAt: 100 });
    expect(cachedDocListTitle(queries, "d-7")).toEqual({ title: "Old title", updatedAt: 100, fresh: true });

    // Invalidating an inactive full list marks its title stale instead of blocking fallback reads.
    await queries.invalidateQueries({ queryKey: ["docs", "list"], refetchType: "none" });
    expect(cachedDocListTitle(queries, "d-7")).toEqual({ title: "Old title", updatedAt: 100, fresh: false });

    // A fresh pinned list entry wins over an invalidated full list entry even if older or newer.
    queries.setQueryData<DocsResponse>(PINNED_DOCS_QUERY_KEY, { docs: [sampleDoc({ ref: "D-7", title: "New title" })] }, { updatedAt: 200 });
    expect(cachedDocListTitle(queries, "d-7")).toEqual({ title: "New title", updatedAt: 200, fresh: true });
    expect(cachedDocListTitle(queries, "D-99")).toBeUndefined();
  });
});
