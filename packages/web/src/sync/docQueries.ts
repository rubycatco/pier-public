/**
 * Which of the page's Doc queries a `doc:updated` makes stale (T-700).
 *
 * An event that names a Doc changed that one only: the lists (`["docs", "list", …]`), which show it, are asked
 * again, and of the queries kept per Doc (`["docs", "one" | "comments", ref, …]`) only its own: a page holding
 * nine Docs asked again for all nine on every edit of any other Doc. An event that names none, and any `["docs", …]`
 * query not kept per Doc, is asked again as before.
 */

import type { Query, QueryFilters } from "@tanstack/react-query";

/** The queries kept per Doc, whose key's third part is the Doc's ref. */
const PER_DOC = new Set(["one", "comments"]);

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
