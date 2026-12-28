import { randomKey } from "../messages/sendAttempt.ts";
import { navigateHash } from "../routes.ts";
import type { DocIndexFilter } from "./docsIndex.ts";

export interface DocVisit {
  readonly hash: string;
  readonly filter: DocIndexFilter;
  readonly ref: string;
  readonly index: number;
  readonly scrollTop: number;
}

// Only the opaque key goes into browser history. The search text stays in this tab and signed-in session.
const visits = new WeakMap<object, Map<string, DocVisit>>();

/** Opens the Doc's row at `href`, its page's back control returning to the list as it stood. */
export function openFromDocs(session: object, visit: DocVisit, href: string, more: object = {}): void {
  const recent = visits.get(session) ?? new Map<string, DocVisit>();
  visits.set(session, recent);
  const key = randomKey();
  recent.set(key, visit);
  if (recent.size > 50) recent.delete(recent.keys().next().value!);
  history.replaceState({ docList: key }, "", visit.hash);
  navigateHash(href, "push", { ...more, fromDocs: key });
}

export function returningList(session: object): DocVisit | undefined {
  const visit = visits.get(session)?.get(history.state?.docList);
  return visit?.hash === location.hash ? visit : undefined;
}

export function originList(session: object, ref: string): string | undefined {
  const visit = visits.get(session)?.get(history.state?.fromDocs);
  return visit?.ref === ref ? visit.hash : undefined;
}

/** Reading an unread Doc or archiving it can remove the row. Keep the next one within keyboard reach. */
export function returnRow(visit: Pick<DocVisit, "ref" | "index">, refs: readonly string[]): string | undefined {
  return refs.includes(visit.ref) ? visit.ref : refs[Math.min(visit.index, refs.length - 1)];
}
