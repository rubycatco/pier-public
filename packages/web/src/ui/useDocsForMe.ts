import { useMemo } from "react";

import { docsForMe, type DocForMe } from "../docs/docsForMe.ts";
import { answered } from "../kept/kept.ts";
import { useDocInbox, useInbox } from "./session.ts";

const NONE: readonly DocForMe[] = [];

/**
 * The Docs with something unread for the reader (`docsForMe`). Their list is asked for only while the inbox counts one, so
 * that a page with none asks nothing more. `loaded` once they are known, or known not to come; the browser keeps none
 * (`kept/parts.ts`), and what it kept of the inbox does not say that there are none now.
 */
export function useDocsForMe() {
  const inbox = useInbox();
  const some = (inbox.data?.docs?.needs_me ?? 0) > 0;
  const list = useDocInbox(some);
  const entries = some ? list.data?.entries : undefined;
  const docs = useMemo(() => (entries === undefined ? NONE : docsForMe(entries)), [entries]);
  const failed = some && list.isError;
  return { docs, loaded: failed || inbox.isError || (answered(inbox) !== undefined && (!some || entries !== undefined)), error: failed ? list.error : null, retry: list.refetch };
}
