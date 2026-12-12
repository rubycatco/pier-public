/**
 * How a message is written as a reference (T-212), and where a place that refers to something leads: the page's
 * side of the grammar in `@pier/shared/protocol` refs.ts. The server names sources the same way
 * (`packages/server/src/refs/refs.ts` `messageRef`).
 */

import { DOC_REF_PATTERN, parseRef, type RefSourceDto, type RefsResponse } from "@pier/shared/protocol";

import { hashForDoc, hashForRef, hashForTarget, withMessage } from "../routeHash.ts";

/**
 * How the viewer writes message `seq` of the conversation they address as `target`: `T-50:4`, `D-12:3`,
 * `#general:12`, `#general:12:3`, `<conversation id>:4`; a direct conversation's as both of its two write it,
 * `dm:alice+bob:7`, `dm:alice+bob:7:2`.
 */
export function messageRefFor(target: string, seq: number, myHandle: string): string {
  const direct = /^@([^:]+)((?::\d+)?)$/.exec(target);
  if (direct?.[1] !== undefined) {
    const pair = [direct[1].toLowerCase(), myHandle.toLowerCase()].toSorted().join("+");
    return `dm:${pair}${direct[2] ?? ""}:${seq}`;
  }
  return `${target}:${seq}`;
}

/** Where a place that refers to something leads: its message brought into view, or the Doc's page. */
export function hashForRefSource(source: Pick<RefSourceDto, "ref" | "kind" | "conversation_target" | "seq">, myHandle: string): string {
  const ref = parseRef(source.ref);
  const byRef = ref === undefined ? undefined : hashForRef(ref, myHandle);
  if (byRef !== undefined) return byRef;
  // A message of an archived channel is named by the conversation's id.
  if (source.kind === "doc" && DOC_REF_PATTERN.test(source.conversation_target)) return hashForDoc(source.conversation_target);
  return withMessage(hashForTarget(source.conversation_target), source.seq);
}

/** The offset of the page of `GET /api/refs` after `last`, or undefined when every place is listed. */
export function nextRefsOffset(last: Pick<RefsResponse, "offset" | "total"> & { readonly sources: readonly unknown[] }): number | undefined {
  const next = last.offset + last.sources.length;
  return last.sources.length > 0 && next < last.total ? next : undefined;
}
