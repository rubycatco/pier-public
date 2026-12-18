/**
 * Reviewing an agent's request to publish Docs before approving it (`waiting_action` of kind `publish_docs`; server:
 * packages/server/src/docs/publishRequest.ts). The Task's page lists the Docs the request holds, reads each one's
 * public preview state, and approves only once every Doc's draft is still the one asked about and none is blocked,
 * sending what was seen of each: its warnings' hash. Board cards and source posts offer no approval for it.
 */

import type { DocPublicationStateResponse, PublicationPreflightFindingDto, PublishAck, PublishDocHeldDto, TaskDto, TaskWaitingActionReviewResponse } from "@pier/shared/protocol";

/** What a Doc of the request comes to now. */
export type PublishDocCheck =
  | { readonly kind: "loading" }
  /** Its draft was saved again, published, discarded or its link revoked since it was asked. */
  | { readonly kind: "changed" }
  | { readonly kind: "blocked" }
  | { readonly kind: "ready"; readonly warnings: readonly PublicationPreflightFindingDto[]; readonly warningsSha256: string | null };

export function checkPublishDoc(held: PublishDocHeldDto, state: DocPublicationStateResponse | undefined): PublishDocCheck {
  // The list of the request is read again whenever a Doc changes: it says so before the Doc's own state is read again.
  if (held.changed === true) return { kind: "changed" };
  if (state === undefined) return { kind: "loading" };
  const draft = state.draft;
  if (
    draft === null ||
    draft.revision !== held.draft_revision ||
    draft.content_sha256 !== held.content_sha256 ||
    draft.approval_nonce !== held.approval_nonce
  ) {
    return { kind: "changed" };
  }
  if (draft.preflight.blocked) return { kind: "blocked" };
  return { kind: "ready", warnings: draft.preflight.findings.filter((finding) => finding.severity === "warn"), warningsSha256: draft.preflight.warnings_sha256 };
}

/**
 * What approving sends: for the request the list was read for, which must still be the one the Task waits for, every
 * Doc ready. Undefined while that is not so, and approving is not offered.
 */
export function publishAck(
  task: Pick<TaskDto, "waiting_event_id">,
  review: TaskWaitingActionReviewResponse | undefined,
  checks: readonly PublishDocCheck[],
): { readonly waitingEventId: string; readonly ack: readonly PublishAck[] } | undefined {
  if (review === undefined || review.kind !== "publish_docs" || review.waiting_event_id !== task.waiting_event_id) return undefined;
  const docs = review.docs ?? [];
  if ((review.unseen_docs ?? 0) > 0 || docs.length === 0 || checks.length !== docs.length) return undefined;
  const ack: PublishAck[] = [];
  for (const [index, doc] of docs.entries()) {
    const check = checks[index];
    if (check?.kind !== "ready") return undefined;
    ack.push({ doc_id: doc.doc_id, warnings_sha256: check.warningsSha256 });
  }
  return { waitingEventId: review.waiting_event_id, ack };
}

/** Preflight's rules in words, for the review and the Doc's own publication panel. */
export const PREFLIGHT_RULE_LABEL: Readonly<Record<PublicationPreflightFindingDto["rule"], string>> = {
  credential: "Credential",
  attachment_link: "Attachment link",
  private_excerpt: "Private excerpt",
  unsafe_url: "Unsafe URL",
  local_path: "Local path",
  email: "Email",
  internal_host: "Internal host",
  private_reference: "Private reference",
  private_source_doc: "Private source",
};

/** The request at a glance, for the line above a list of several Docs. */
export interface PublishSummary {
  readonly total: number;
  /** Docs whose state has not come back yet. */
  readonly checking: number;
  /** Docs that are ready, with or without warnings. */
  readonly ready: number;
  /** Ready Docs with at least one warning, and how many warnings they have in all. */
  readonly withWarnings: number;
  readonly warnings: number;
  readonly changed: number;
  readonly blocked: number;
  readonly newLinks: number;
}

export function summarizePublish(docs: readonly Pick<PublishDocHeldDto, "new_link">[], checks: readonly PublishDocCheck[]): PublishSummary {
  let checking = 0;
  let ready = 0;
  let withWarnings = 0;
  let warnings = 0;
  let changed = 0;
  let blocked = 0;
  for (const [index] of docs.entries()) {
    const check = checks[index] ?? { kind: "loading" };
    if (check.kind === "loading") checking += 1;
    else if (check.kind === "changed") changed += 1;
    else if (check.kind === "blocked") blocked += 1;
    else {
      ready += 1;
      if (check.warnings.length > 0) {
        withWarnings += 1;
        warnings += check.warnings.length;
      }
    }
  }
  return { total: docs.length, checking, ready, withWarnings, warnings, changed, blocked, newLinks: docs.filter((doc) => doc.new_link).length };
}

const plural = (count: number, one: string, many = `${one}s`): string => `${count} ${count === 1 ? one : many}`;

/** What approving does, on its button: it confirms the warnings only when there are some to confirm. */
export function approveLabel(summary: PublishSummary): string {
  const docs = plural(summary.total, "Doc");
  if (summary.checking > 0 || summary.warnings === 0) return `Publish ${docs}`;
  return `Confirm ${plural(summary.warnings, "warning")} and publish ${docs}`;
}

/** The line above the list: how many Docs, what publishing does to their links, and what still needs a look. */
export function summaryLine(summary: PublishSummary): string {
  const parts = [plural(summary.total, "Doc")];
  if (summary.newLinks === summary.total) parts.push(summary.total === 1 ? "gets a new public link" : "all get a new public link");
  else if (summary.newLinks === 0) parts.push(summary.total === 1 ? "updates its public link" : "all update their public link");
  else parts.push(`${summary.newLinks} get a new link, ${summary.total - summary.newLinks} update theirs`);
  const state: string[] = [];
  if (summary.checking > 0) state.push(`checking ${summary.checking}`);
  if (summary.blocked > 0) state.push(`${summary.blocked} blocked`);
  if (summary.changed > 0) state.push(`${summary.changed} changed since asked`);
  if (summary.withWarnings > 0) state.push(`${plural(summary.withWarnings, "Doc")} with warnings`);
  if (state.length === 0) state.push(summary.total === 1 ? "ready" : "all ready");
  return `${parts.join(" · ")} · ${state.join(", ")}`;
}
