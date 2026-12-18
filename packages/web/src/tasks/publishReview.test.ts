import { describe, expect, it } from "vitest";

import type { DocPublicationStateResponse, PublishDocHeldDto, TaskWaitingActionReviewResponse } from "@pier/shared/protocol";

import { approveLabel, checkPublishDoc, publishAck, summarizePublish, summaryLine } from "./publishReview.ts";
import { reviewedOnTaskPage } from "./waitingOptions.ts";

const SHA = "a".repeat(64);
const WARNINGS = "b".repeat(64);
const held = (ref: string): PublishDocHeldDto => ({ doc_id: `id-${ref}`, ref, draft_revision: 2, content_sha256: SHA, approval_nonce: `nonce-${ref}`, new_link: true });

function state(ref: string, change: { revision?: number; nonce?: string; blocked?: boolean; warnings?: boolean } = {}): DocPublicationStateResponse {
  return {
    doc_ref: ref,
    doc_version: 1,
    can_publish: true,
    draft: {
      revision: change.revision ?? 2,
      source_version: 1,
      title: "Title",
      content: "Text",
      byline: null,
      content_sha256: SHA,
      approval_nonce: change.nonce ?? `nonce-${ref}`,
      updated_by: "scout",
      updated_at: "2026-12-14T00:00:00.000Z",
      preflight: {
        blocked: change.blocked ?? false,
        warnings_sha256: change.warnings === true ? WARNINGS : null,
        findings:
          change.warnings === true
            ? [{ severity: "warn", rule: "email", field: "content", line: 1, message: "An email address", excerpt: "a@b.c" }]
            : [],
        degraded_links: [],
        degraded_images: [],
      },
      preview_html: "<html></html>",
      doc_refs: [],
    },
    published: null,
    public_link: null,
    latest_publication: null,
    linked_from: [],
  } as DocPublicationStateResponse;
}

const review = (docs: readonly PublishDocHeldDto[], event = "event-1", unseen = 0): TaskWaitingActionReviewResponse => ({
  waiting_event_id: event,
  kind: "publish_docs",
  docs,
  unseen_docs: unseen,
});

describe("reviewing a request to publish Docs", () => {
  it("is approved on the Task's page only", () => {
    expect(reviewedOnTaskPage({ status: "waiting", waiting_action: { kind: "publish_docs" } })).toBe(true);
    expect(reviewedOnTaskPage({ status: "waiting", waiting_action: { kind: "create_agent" } })).toBe(false);
    expect(reviewedOnTaskPage({ status: "in_progress", waiting_action: { kind: "publish_docs" } })).toBe(false);
  });

  it("marks a Doc changed when its revision or confirmation code moved, and blocked when preflight blocks it", () => {
    expect(checkPublishDoc(held("D-1"), undefined).kind).toBe("loading");
    // The request's list says it changed before the Doc's own state is read again.
    expect(checkPublishDoc({ ...held("D-1"), changed: true }, state("D-1")).kind).toBe("changed");
    expect(checkPublishDoc({ ...held("D-1"), changed: true }, undefined).kind).toBe("changed");
    expect(checkPublishDoc({ ...held("D-1"), changed: false }, state("D-1")).kind).toBe("ready");
    expect(checkPublishDoc(held("D-1"), state("D-1", { revision: 3 })).kind).toBe("changed");
    expect(checkPublishDoc(held("D-1"), state("D-1", { nonce: "revoked-since" })).kind).toBe("changed");
    expect(checkPublishDoc(held("D-1"), state("D-1", { blocked: true })).kind).toBe("blocked");
    expect(checkPublishDoc(held("D-1"), state("D-1", { warnings: true }))).toMatchObject({ kind: "ready", warningsSha256: WARNINGS });
  });

  it("offers approval only for the request asked now, with every Doc ready, sending each one's warnings", () => {
    const docs = [held("D-1"), held("D-2")];
    const ready = [checkPublishDoc(docs[0]!, state("D-1")), checkPublishDoc(docs[1]!, state("D-2", { warnings: true }))];
    expect(publishAck({ waiting_event_id: "event-1" }, review(docs), ready)).toEqual({
      waitingEventId: "event-1",
      ack: [
        { doc_id: "id-D-1", warnings_sha256: null },
        { doc_id: "id-D-2", warnings_sha256: WARNINGS },
      ],
    });
    // A list read for an earlier request, a Doc not ready, or one the owner cannot see: no approval.
    expect(publishAck({ waiting_event_id: "event-2" }, review(docs), ready)).toBeUndefined();
    expect(publishAck({ waiting_event_id: "event-1" }, review(docs), [ready[0]!, { kind: "changed" }])).toBeUndefined();
    expect(publishAck({ waiting_event_id: "event-1" }, review(docs), ready.slice(0, 1))).toBeUndefined();
    expect(publishAck({ waiting_event_id: "event-1" }, review(docs, "event-1", 1), ready)).toBeUndefined();
  });

  it("sums up several Docs in one line and names on the button the warnings approving confirms", () => {
    const docs = [held("D-1"), held("D-2"), held("D-3")];
    const checking = summarizePublish(docs, [checkPublishDoc(docs[0]!, state("D-1")), { kind: "loading" }]);
    expect(checking).toMatchObject({ total: 3, checking: 2, ready: 1, warnings: 0 });
    expect(summaryLine(checking)).toBe("3 Docs · all get a new public link · checking 2");
    expect(approveLabel(checking)).toBe("Publish 3 Docs");

    const mixed = [held("D-1"), { ...held("D-2"), new_link: false }, held("D-3")];
    const done = summarizePublish(mixed, [
      checkPublishDoc(mixed[0]!, state("D-1")),
      checkPublishDoc(mixed[1]!, state("D-2", { warnings: true })),
      checkPublishDoc(mixed[2]!, state("D-3", { blocked: true })),
    ]);
    expect(done).toMatchObject({ checking: 0, ready: 2, withWarnings: 1, warnings: 1, blocked: 1, newLinks: 2 });
    expect(summaryLine(done)).toBe("3 Docs · 2 get a new link, 1 update theirs · 1 blocked, 1 Doc with warnings");
    expect(approveLabel(done)).toBe("Confirm 1 warning and publish 3 Docs");

    const one = summarizePublish([held("D-1")], [checkPublishDoc(held("D-1"), state("D-1"))]);
    expect(summaryLine(one)).toBe("1 Doc · gets a new public link · ready");
    expect(approveLabel(one)).toBe("Publish 1 Doc");
  });
});
