/**
 * Doc React Query keys, invalidation rules (T-700), and cache helpers shared across
 * the sidebar's lightweight pinned list (`GET /api/docs?pinned=true`), full Doc lists,
 * and single-Doc queries (T-1747).
 *
 * An event that names a Doc changed that one only: the lists (`["docs", "list", …]`), which show it, are asked
 * again, and of the queries kept per Doc (`["docs", "one" | "comments", ref, …]`) only its own: a page holding
 * nine Docs asked again for all nine on every edit of any other Doc. An event that names none, and any `["docs", …]`
 * query not kept per Doc, is asked again as before.
 */

import type { Query, QueryClient, QueryFilters } from "@tanstack/react-query";

import type { DocContentResponse, DocDto, DocsResponse } from "@pier/shared/protocol";

import { withPinnedAt } from "../sidebarOrder.ts";
import { patchQueryData } from "./queryRefresh.ts";

/** Independent cache key for `GET /api/docs?pinned=true` (omits `status_line`, never overwrites `["docs", "list"]`). */
export const PINNED_DOCS_QUERY_KEY = ["docs", "list", "pinned"] as const;

/** The queries kept per Doc, whose key's third part is the Doc's ref. */
const PER_DOC = new Set(["one", "comments"]);

const isPinnedDocsKey = (queryKey: readonly unknown[]): boolean =>
  queryKey.length === 3 && queryKey[0] === "docs" && queryKey[1] === "list" && queryKey[2] === "pinned";

const isPinnedTimestamp = (value: string | null | undefined): value is string =>
  typeof value === "string" && value !== "";

/** True when `query` is a Doc query that a change of the Doc `docRef` (as `D-12`) may make stale. */
export function docQueryStaleAfter(query: Pick<Query, "queryKey">, docRef: string): boolean {
  const [root, kind, ref] = query.queryKey;
  if (root !== "docs") return false;
  if (typeof kind !== "string" || !PER_DOC.has(kind) || typeof ref !== "string") return true;
  return ref.toUpperCase() === docRef.toUpperCase();
}

/** The filter for the Doc queries a `doc:updated` makes stale: all of them when it names no Doc. */
export function docQueriesStaleAfter(docRef: string | undefined): QueryFilters {
  if (docRef === undefined) return { queryKey: ["docs"] };
  return { predicate: (query) => docQueryStaleAfter(query, docRef) };
}

/** Looks up a cached `DocDto` by conversation id across Doc list and single-Doc queries, preferring the freshest copy. */
export function findCachedDoc(queries: QueryClient, conversationId: string): DocDto | undefined {
  let newestAt = -1;
  let found: DocDto | undefined;
  for (const query of queries.getQueryCache().findAll({ queryKey: ["docs", "list"] })) {
    const data = query.state.data as DocsResponse | undefined;
    const match = data?.docs.find((entry) => entry.conversation_id === conversationId);
    if (match !== undefined && query.state.dataUpdatedAt >= newestAt) {
      newestAt = query.state.dataUpdatedAt;
      found = match;
    }
  }
  for (const query of queries.getQueryCache().findAll({ queryKey: ["docs", "one"] })) {
    const data = query.state.data as DocContentResponse | undefined;
    if (data?.doc.conversation_id === conversationId && query.state.dataUpdatedAt >= newestAt) {
      newestAt = query.state.dataUpdatedAt;
      found = data.doc;
    }
  }
  return found;
}

/** Title metadata read from cached `["docs", "list", ...]` queries without starting a fetch. */
export interface CachedDocTitle {
  readonly title: string;
  readonly updatedAt: number;
  /** True when the list query supplying this title is active or has not been invalidated since its last fetch. */
  readonly fresh: boolean;
}

/** Finds a Doc's title in any already-cached Doc list (`["docs", "list", ...]`) without starting a fetch. */
export function cachedDocListTitle(queries: QueryClient, docRef: string): CachedDocTitle | undefined {
  const upper = docRef.toUpperCase();
  let best: CachedDocTitle | undefined;
  for (const query of queries.getQueryCache().findAll({ queryKey: ["docs", "list"] })) {
    const data = query.state.data as DocsResponse | undefined;
    const match = data?.docs.find((entry) => entry.ref.toUpperCase() === upper);
    if (match === undefined) continue;
    const fresh = query.isActive() || !query.state.isInvalidated;
    const updatedAt = query.state.dataUpdatedAt;
    if (best === undefined || (fresh && !best.fresh) || (fresh === best.fresh && updatedAt >= best.updatedAt)) {
      best = { title: match.title, updatedAt, fresh };
    }
  }
  return best;
}

/**
 * Resolves the latest server-known `pinned_at` for a Doc conversation across `["docs", "list", "pinned"]`,
 * `["docs", "one", ...]`, and other `["docs", "list", ...]` queries by newest `dataUpdatedAt`.
 */
export function getServerDocPinnedAt(queries: QueryClient, conversationId: string): string | null | undefined {
  let newestAt = -1;
  let result: string | null | undefined;
  let hasResult = false;
  const consider = (updatedAt: number, value: string | null | undefined): void => {
    if (!hasResult || updatedAt >= newestAt) {
      newestAt = updatedAt;
      result = value;
      hasResult = true;
    }
  };

  for (const query of queries.getQueryCache().findAll({ queryKey: ["docs", "list"] })) {
    const data = query.state.data as DocsResponse | undefined;
    if (data === undefined) continue;
    const match = data.docs.find((entry) => entry.conversation_id === conversationId);
    if (match !== undefined) {
      consider(query.state.dataUpdatedAt, match.status === "archived" ? null : match.pinned_at);
    } else if (isPinnedDocsKey(query.queryKey)) {
      // The pinned query holds every visible, non-archived pinned Doc; absence means unpinned.
      consider(query.state.dataUpdatedAt, null);
    }
  }
  for (const query of queries.getQueryCache().findAll({ queryKey: ["docs", "one"] })) {
    const data = query.state.data as DocContentResponse | undefined;
    if (data?.doc.conversation_id === conversationId) {
      consider(query.state.dataUpdatedAt, data.doc.status === "archived" ? null : data.doc.pinned_at);
    }
  }
  return result;
}

/**
 * Applies optimistic pin/unpin overrides to the pinned-only Doc list. Newly pinned Docs not yet returned by
 * `GET /api/docs?pinned=true` are pulled from `lookupDoc` (e.g. `["docs", "one", ref]` or `["docs", "list"]`) so
 * pinning from `DocPage` shows up in the sidebar immediately.
 */
export function applyPinnedDocOverrides(
  pinnedDocs: readonly DocDto[],
  overrides: ReadonlyMap<string, string | null>,
  lookupDoc: (conversationId: string) => DocDto | undefined,
): readonly DocDto[] {
  if (overrides.size === 0) return pinnedDocs;
  const seen = new Set<string>();
  const next = pinnedDocs.map((doc) => {
    seen.add(doc.conversation_id);
    return overrides.has(doc.conversation_id)
      ? withPinnedAt(doc, doc.status === "archived" ? null : (overrides.get(doc.conversation_id) ?? null))
      : doc;
  });
  for (const [conversationId, pinnedAt] of overrides) {
    if (seen.has(conversationId) || !isPinnedTimestamp(pinnedAt)) continue;
    const candidate = lookupDoc(conversationId);
    if (candidate !== undefined && candidate.status !== "archived") {
      seen.add(conversationId);
      next.push(withPinnedAt(candidate, pinnedAt));
    }
  }
  return next;
}

/**
 * Updates cached Doc queries (`["docs", "list"]`, folder lists, `["docs", "list", "pinned"]`, and `["docs", "one"]`)
 * after a pin/unpin request settles, without overwriting `status_line` on full Doc list entries.
 * Returns `true` when `PINNED_DOCS_QUERY_KEY` should be invalidated because a newly pinned Doc was not in cache.
 */
export function applyDocPinSettled(
  queries: QueryClient,
  conversationId: string,
  pinnedAt: string | null,
): boolean {
  const cachedDoc = findCachedDoc(queries, conversationId);

  for (const query of queries.getQueryCache().findAll({ queryKey: ["docs", "list"] })) {
    if (isPinnedDocsKey(query.queryKey)) continue;
    patchQueryData<DocsResponse>(queries, query.queryKey, (prev) => {
      if (prev === undefined || !prev.docs.some((entry) => entry.conversation_id === conversationId)) return prev;
      return {
        ...prev,
        docs: prev.docs.map((entry) =>
          entry.conversation_id === conversationId
            ? withPinnedAt(entry, entry.status === "archived" ? null : pinnedAt)
            : entry,
        ),
      };
    });
  }

  for (const [key, cached] of queries.getQueriesData<DocContentResponse>({ queryKey: ["docs", "one"] })) {
    if (cached?.doc.conversation_id === conversationId) {
      patchQueryData<DocContentResponse>(queries, key, () => ({
        ...cached,
        doc: withPinnedAt(cached.doc, cached.doc.status === "archived" ? null : pinnedAt),
      }));
    }
  }

  let needsPinnedRefresh = false;
  patchQueryData<DocsResponse>(queries, PINNED_DOCS_QUERY_KEY, (prev) => {
    if (prev === undefined) return prev;
    if (!isPinnedTimestamp(pinnedAt)) {
      if (!prev.docs.some((entry) => entry.conversation_id === conversationId)) return prev;
      return { ...prev, docs: prev.docs.filter((entry) => entry.conversation_id !== conversationId) };
    }
    const existingIndex = prev.docs.findIndex((entry) => entry.conversation_id === conversationId);
    if (existingIndex !== -1) {
      const existing = prev.docs[existingIndex]!;
      if (existing.status === "archived") {
        return { ...prev, docs: prev.docs.filter((entry) => entry.conversation_id !== conversationId) };
      }
      return {
        ...prev,
        docs: prev.docs.map((entry) =>
          entry.conversation_id === conversationId ? withPinnedAt(entry, pinnedAt) : entry,
        ),
      };
    }
    if (cachedDoc !== undefined && cachedDoc.status !== "archived") {
      return { ...prev, docs: [withPinnedAt(cachedDoc, pinnedAt), ...prev.docs] };
    }
    needsPinnedRefresh = true;
    return prev;
  });

  return needsPinnedRefresh;
}
