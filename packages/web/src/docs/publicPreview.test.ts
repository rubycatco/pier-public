import { describe, expect, it } from "vitest";

import type { DocPublicationDraftDto } from "@pier/shared/protocol";

import {
  assembleSelectedSections,
  evaluatePublishGate,
  expectedRevisionForSave,
  isDraftDirty,
  PublicPreviewEditStore,
  publicPreviewTextUrl,
  reconcileFormAfterSave,
  splitDocSections,
} from "./publicPreview.ts";

describe("splitDocSections & assembleSelectedSections", () => {
  it("splits leading intro and h1-h3 headings while ignoring # comments inside fenced code blocks", () => {
    const markdown = [
      "Opening summary line.",
      "",
      "## Goals",
      "Ship safely.",
      "",
      "```bash",
      "# Not a heading",
      "## Also not a heading",
      "echo ok",
      "```",
      "",
      "### Internal Notes",
      "Drop this before sharing.",
      "",
      "## Next Steps",
      "#### Minor sub-item stays with Next Steps",
      "Keep reading.",
    ].join("\n");

    const sections = splitDocSections(markdown);
    expect(sections.map((section) => ({ level: section.level, heading: section.heading }))).toEqual([
      { level: 0, heading: "Introduction" },
      { level: 2, heading: "Goals" },
      { level: 3, heading: "Internal Notes" },
      { level: 2, heading: "Next Steps" },
    ]);
    expect(sections[1]?.text).toContain("# Not a heading");
    expect(sections[3]?.text).toContain("#### Minor sub-item stays with Next Steps");

    const selected = new Set([sections[0]!.id, sections[1]!.id, sections[3]!.id]);
    const assembled = assembleSelectedSections(sections, selected);
    expect(assembled).toContain("Opening summary line.");
    expect(assembled).toContain("Ship safely.");
    expect(assembled).toContain("Keep reading.");
    expect(assembled).not.toContain("Internal Notes");
    expect(assembled).not.toContain("Drop this before sharing.");
  });

  it("handles tilde fences and empty docs cleanly", () => {
    expect(splitDocSections("   \n\n")).toEqual([]);
    const sections = splitDocSections("~~~sh\n# comment\n~~~\n\n## Real Heading\nBody");
    expect(sections.map((section) => section.heading)).toEqual(["Introduction", "Real Heading"]);
  });
});

describe("isDraftDirty & evaluatePublishGate", () => {
  const baseDraft: DocPublicationDraftDto = {
    revision: 2,
    source_version: 3,
    title: "Public Title",
    content: "Clean body",
    byline: null,
    content_sha256: "a".repeat(64),
    approval_nonce: "00000000-0000-4000-8000-000000000001",
    updated_by: "owner",
    updated_at: "2026-12-07T00:00:00.000Z",
    preflight: { blocked: false, warnings_sha256: null, findings: [], degraded_links: [], degraded_images: [] },
    preview_html: "<!doctype html><title>Public Title</title>",
  };

  it("detects even a one-character edit and normalizes blank byline to null", () => {
    expect(isDraftDirty({ title: "Public Title", content: "Clean body", byline: "   " }, baseDraft)).toBe(false);
    expect(isDraftDirty({ title: "Public Title", content: "Clean body!", byline: "" }, baseDraft)).toBe(true);
    expect(isDraftDirty({ title: "Public Title", content: "Clean body", byline: "Team" }, baseDraft)).toBe(true);
    expect(isDraftDirty({ title: "Public Title", content: "Clean body", byline: "" }, null)).toBe(true);
  });

  it("requires owner permission, clean saved draft, no blocks, acknowledged warnings, and preview confirmation", () => {
    expect(
      evaluatePublishGate({
        canPublish: true,
        draft: baseDraft,
        dirty: false,
        warningsAcknowledged: false,
        previewConfirmed: true,
      }),
    ).toEqual({ ok: true });

    expect(
      evaluatePublishGate({
        canPublish: false,
        draft: baseDraft,
        dirty: false,
        warningsAcknowledged: true,
        previewConfirmed: true,
      }).ok,
    ).toBe(false);

    expect(
      evaluatePublishGate({
        canPublish: true,
        draft: baseDraft,
        dirty: true,
        warningsAcknowledged: true,
        previewConfirmed: true,
      }).ok,
    ).toBe(false);

    const warnedDraft: DocPublicationDraftDto = {
      ...baseDraft,
      preflight: {
        blocked: false,
        warnings_sha256: "b".repeat(64),
        findings: [{ severity: "warn", rule: "email", field: "content", line: 1, excerpt: "a@b.com", message: "Email" }],
        degraded_links: [],
        degraded_images: [],
      },
    };
    expect(
      evaluatePublishGate({
        canPublish: true,
        draft: warnedDraft,
        dirty: false,
        warningsAcknowledged: false,
        previewConfirmed: true,
      }).ok,
    ).toBe(false);
    expect(
      evaluatePublishGate({
        canPublish: true,
        draft: warnedDraft,
        dirty: false,
        warningsAcknowledged: true,
        previewConfirmed: true,
      }),
    ).toEqual({ ok: true });

    const blockedDraft: DocPublicationDraftDto = {
      ...baseDraft,
      preflight: {
        blocked: true,
        warnings_sha256: null,
        findings: [{ severity: "block", rule: "credential", field: "content", line: 1, excerpt: "pier…", message: "Secret" }],
        degraded_links: [],
        degraded_images: [],
      },
    };
    expect(
      evaluatePublishGate({
        canPublish: true,
        draft: blockedDraft,
        dirty: false,
        warningsAcknowledged: true,
        previewConfirmed: true,
      }).ok,
    ).toBe(false);
  });

  it("computes expected_revision from base revision and explicit conflict overrides", () => {
    expect(expectedRevisionForSave(0)).toBe(0);
    expect(expectedRevisionForSave(3)).toBe(3);
    expect(expectedRevisionForSave(1, 4)).toBe(4);
    expect(expectedRevisionForSave(2, null)).toBe(0);
  });

  it("preserves in-flight editor changes when an earlier save completes", () => {
    const submitted = { title: "  Public Title  ", content: "First paragraph", byline: "  Team  " };
    const saved = { title: "Public Title", content: "First paragraph", byline: "Team" };
    // Unchanged while save was in flight: adopt server-normalized values.
    expect(reconcileFormAfterSave(submitted, submitted, saved)).toEqual({
      title: "Public Title",
      content: "First paragraph",
      byline: "Team",
    });
    // Edited while save was in flight: keep user's newer text untouched.
    const editedInFlight = { ...submitted, content: "First paragraph\nSecond paragraph typed mid-save" };
    expect(reconcileFormAfterSave(editedInFlight, submitted, saved)).toBe(editedInFlight);
  });

  it("retains unsaved public preview edits across Escape dismissal and drops entries once reverted or saved", () => {
    const store = new PublicPreviewEditStore();
    const baseline = {
      form: { title: "Initial Title", content: "## Intro\nHello", byline: "" },
      baseRevision: 2,
      sourceVersion: 3,
    };

    expect(store.get("D-7")).toBeUndefined();

    // Recording values identical to baseline stores nothing so clean previews load fresh server state later.
    store.record("d-7", baseline, baseline);
    expect(store.get("D-7")).toBeUndefined();

    // Unsaved edits are preserved case-insensitively with their starting revision.
    const edited = {
      form: { title: "Edited Public Title", content: "## Intro\nUpdated body", byline: "Pier Team" },
      baseRevision: 2,
      sourceVersion: 3,
    };
    store.record("d-7", edited, baseline);
    expect(store.get("D-7")).toEqual(edited);

    // Reverting back to baseline or explicitly clearing removes the stored edit.
    store.record("D-7", baseline, baseline);
    expect(store.get("D-7")).toBeUndefined();

    store.record("D-7", edited, baseline);
    store.clear("d-7");
    expect(store.get("D-7")).toBeUndefined();

    expect(publicPreviewTextUrl(null)).toBeNull();
    expect(publicPreviewTextUrl("   ")).toBeNull();
    expect(publicPreviewTextUrl("https://pier.example/p/token_abc123")).toBe(
      "https://pier.example/p/token_abc123.txt",
    );
    expect(publicPreviewTextUrl("https://pier.example/p/token_abc123.txt")).toBe(
      "https://pier.example/p/token_abc123.txt",
    );
  });
});
