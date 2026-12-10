import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent } from "react";

import {
  MAX_DOC_CONTENT_LENGTH,
  MAX_DOC_TITLE_LENGTH,
  MAX_PUBLICATION_BYLINE_LENGTH,
  type DocDto,
  type DocPublicationStateResponse,
  type PublicationDraftChangedDetails,
  type PublicationPreflightFindingDto,
  type PublicationPreflightRefusalDetails,
} from "@pier/shared/protocol";

import { ApiError, type Api } from "../api/client.ts";
import {
  assembleSelectedSections,
  evaluatePublishGate,
  expectedRevisionForSave,
  isDraftDirty,
  PublicPreviewEditStore,
  publicPreviewTextUrl,
  reconcileFormAfterSave,
  splitDocSections,
  type DraftFormValues,
} from "../docs/publicPreview.ts";
import { ALERT, CHIP, DANGER_BUTTON, FIELD, formatTime, OUTLINE_BUTTON, PRIMARY_BUTTON, QUIET_BUTTON, TONE } from "./bits.tsx";
import { useEscapeLayer } from "./KeyboardShortcuts.tsx";
import { messageOf, useDocPublication, useSession } from "./session.ts";

const RULE_LABEL: Readonly<Record<PublicationPreflightFindingDto["rule"], string>> = {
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

const FIELD_LABEL: Readonly<Record<PublicationPreflightFindingDto["field"], string>> = {
  title: "title",
  byline: "byline",
  content: "body",
  code_block: "code block",
  link_target: "link target",
  image_src: "image URL",
  image_alt: "image alt",
  definition_target: "reference URL",
  source: "source Doc",
};

function initialFormFor(state: DocPublicationStateResponse, doc: DocDto, sourceContent: string): DraftFormValues {
  if (state.draft !== null) {
    return { title: state.draft.title, content: state.draft.content, byline: state.draft.byline ?? "" };
  }
  if (state.published !== null) {
    return { title: state.published.title, content: state.published.content, byline: state.published.byline ?? "" };
  }
  return { title: doc.title, content: sourceContent, byline: "" };
}

/** One unsaved-edits store per sign-in session, kept while the page is open. */
const previewEditStores = new WeakMap<Api, PublicPreviewEditStore>();

function usePublicPreviewEditStore(): PublicPreviewEditStore {
  const { api } = useSession();
  let store = previewEditStores.get(api);
  if (store === undefined) {
    store = new PublicPreviewEditStore();
    previewEditStores.set(api, store);
  }
  return store;
}

interface DocPublicPreviewProps {
  readonly doc: DocDto;
  readonly sourceContent: string;
  onClose(): void;
}

/**
 * Three-step public preview workspace for a Doc:
 * 1. Pick sections from the source Doc and edit the external draft.
 * 2. Inspect server preflight findings and the exact static visitor HTML.
 * 3. Owner confirms the exact draft revision & digest to publish, update, or revoke.
 */
export function DocPublicPreview({ doc, sourceContent, onClose }: DocPublicPreviewProps) {
  const { api } = useSession();
  const editStore = usePublicPreviewEditStore();
  const queries = useQueryClient();
  const publication = useDocPublication(doc.ref);

  const sections = useMemo(() => splitDocSections(sourceContent), [sourceContent]);
  const [selectedSectionIds, setSelectedSectionIds] = useState<ReadonlySet<string>>(() => new Set(sections.map((section) => section.id)));
  const [showSectionPicker, setShowSectionPicker] = useState(true);

  const remembered = editStore.get(doc.ref);
  const [initialized, setInitialized] = useState(remembered !== undefined);
  const [form, setForm] = useState<DraftFormValues>(
    () => remembered?.form ?? { title: doc.title, content: sourceContent, byline: "" },
  );
  const [baseRevision, setBaseRevision] = useState(() => remembered?.baseRevision ?? 0);
  const [sourceVersion, setSourceVersion] = useState(() => remembered?.sourceVersion ?? doc.version);
  const [saveConflict, setSaveConflict] = useState<{ readonly currentRevision: number | null } | undefined>();
  const [warningsAcknowledged, setWarningsAcknowledged] = useState(false);
  const [previewConfirmed, setPreviewConfirmed] = useState(false);
  const [confirmingRevoke, setConfirmingRevoke] = useState(false);
  const [copied, setCopied] = useState(false);
  const [copiedTxt, setCopiedTxt] = useState(false);
  const [busy, setBusy] = useState<"save" | "discard" | "publish" | "revoke" | undefined>();
  const revokeButtonRef = useRef<HTMLButtonElement>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const copyTxtTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const pendingFocusRevokeRef = useRef(false);
  useEffect(
    () => () => {
      clearTimeout(copyTimerRef.current);
      clearTimeout(copyTxtTimerRef.current);
    },
    [],
  );
  const cancelConfirmRevoke = useCallback(() => {
    pendingFocusRevokeRef.current = true;
    setConfirmingRevoke(false);
  }, []);

  useEscapeLayer(
    confirmingRevoke && publication.data?.can_publish === true && busy === undefined,
    cancelConfirmRevoke,
    "overlay",
  );

  useLayoutEffect(() => {
    if (confirmingRevoke || !pendingFocusRevokeRef.current) return;
    pendingFocusRevokeRef.current = false;
    revokeButtonRef.current?.focus({ preventScroll: true });
  }, [confirmingRevoke]);
  const [error, setError] = useState<string | undefined>();
  const [statusNotice, setStatusNotice] = useState<string | undefined>();

  useEffect(() => {
    setSelectedSectionIds(new Set(sections.map((section) => section.id)));
  }, [sections]);

  useEffect(() => {
    if (initialized || publication.data === undefined) return;
    const pendingEdit = editStore.get(doc.ref);
    if (pendingEdit !== undefined) {
      setForm(pendingEdit.form);
      setBaseRevision(pendingEdit.baseRevision);
      setSourceVersion(pendingEdit.sourceVersion);
    } else {
      setForm(initialFormFor(publication.data, doc, sourceContent));
      setBaseRevision(publication.data.draft?.revision ?? 0);
      setSourceVersion(publication.data.draft?.source_version ?? doc.version);
    }
    setInitialized(true);
  }, [initialized, publication.data, doc, sourceContent, editStore]);

  useLayoutEffect(() => {
    if (!initialized || publication.data === undefined) return;
    editStore.record(
      doc.ref,
      { form, baseRevision, sourceVersion },
      {
        form: initialFormFor(publication.data, doc, sourceContent),
        baseRevision: publication.data.draft?.revision ?? 0,
        sourceVersion: publication.data.draft?.source_version ?? doc.version,
      },
    );
  }, [initialized, editStore, doc, sourceContent, publication.data, form, baseRevision, sourceVersion]);

  const savedDraftKey = publication.data?.draft === null || publication.data?.draft === undefined
    ? "none"
    : `${publication.data.draft.revision}:${publication.data.draft.content_sha256}:${publication.data.draft.approval_nonce}:${publication.data.draft.preflight.warnings_sha256 ?? "none"}`;

  // Any change to the reviewed draft revision, digest, nonce, or preflight warning set resets owner confirmations.
  useEffect(() => {
    setWarningsAcknowledged(false);
    setPreviewConfirmed(false);
  }, [savedDraftKey]);

  const applyServerState = (next: DocPublicationStateResponse): void => {
    queries.setQueryData(["docs", "publication", doc.ref], next);
    void queries.invalidateQueries({ queryKey: ["docs", "list"] });
    void queries.invalidateQueries({ queryKey: ["docs", "one", doc.ref] });
  };

  if (publication.data === undefined) {
    return (
      <div className="m-auto p-6 text-center">
        {publication.error === null ? (
          <p className="text-sm text-ink-500">Loading public preview state…</p>
        ) : (
          <p role="alert" className={ALERT}>
            {messageOf(publication.error)}
          </p>
        )}
      </div>
    );
  }

  const state = publication.data;
  const draft = state.draft;
  const dirty = isDraftDirty(form, draft);
  const blockingFindings = draft?.preflight.findings.filter((finding) => finding.severity === "block") ?? [];
  const warningFindings = draft?.preflight.findings.filter((finding) => finding.severity === "warn") ?? [];
  const publishGate = evaluatePublishGate({
    canPublish: state.can_publish,
    draft,
    dirty,
    warningsAcknowledged,
    previewConfirmed,
  });

  const liveUrl =
    state.public_link?.path !== null && state.public_link?.path !== undefined ? `${window.location.origin}${state.public_link.path}` : null;
  const liveTxtUrl = publicPreviewTextUrl(liveUrl);

  const updateForm = (patch: Partial<DraftFormValues>): void => {
    setForm((current) => ({ ...current, ...patch }));
    setWarningsAcknowledged(false);
    setPreviewConfirmed(false);
    setStatusNotice(undefined);
  };

  const toggleSection = (id: string): void => {
    setSelectedSectionIds((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const loadSelectedSections = (): void => {
    const content = assembleSelectedSections(sections, selectedSectionIds);
    updateForm({ content });
    setSourceVersion(doc.version);
    setStatusNotice(`Loaded ${selectedSectionIds.size} of ${sections.length} section(s) from ${doc.ref} v${doc.version}. Save draft to run preflight.`);
  };

  const saveDraft = (overrideRevision?: number | null): void => {
    if (form.title.trim() === "") return;
    const submitted: DraftFormValues = { title: form.title, content: form.content, byline: form.byline };
    setBusy("save");
    setError(undefined);
    setStatusNotice(undefined);
    api
      .saveDocPublicationDraft(doc.ref, {
        title: submitted.title.trim(),
        content: submitted.content,
        byline: submitted.byline.trim() === "" ? null : submitted.byline.trim(),
        source_version: sourceVersion,
        expected_revision: expectedRevisionForSave(baseRevision, overrideRevision),
      })
      .then((next) => {
        applyServerState(next);
        if (next.draft !== null) {
          const saved = next.draft;
          setForm((current) => reconcileFormAfterSave(current, submitted, saved));
          setBaseRevision(saved.revision);
          setSourceVersion(saved.source_version);
        }
        setSaveConflict(undefined);
        setWarningsAcknowledged(false);
        setPreviewConfirmed(false);
        setStatusNotice(`Saved draft rev #${next.draft?.revision ?? 1} and updated preflight + visitor preview.`);
      })
      .catch((failure: unknown) => {
        if (failure instanceof ApiError && failure.code === "PUBLICATION_DRAFT_CHANGED") {
          const details = failure.body as Partial<PublicationDraftChangedDetails> | undefined;
          setSaveConflict({ currentRevision: details?.current_revision ?? null });
          void queries.invalidateQueries({ queryKey: ["docs", "publication", doc.ref] });
          return;
        }
        setError(messageOf(failure));
      })
      .finally(() => setBusy(undefined));
  };

  const onSaveDraft = (event: FormEvent): void => {
    event.preventDefault();
    saveDraft();
  };

  const onDiscardDraft = (): void => {
    setBusy("discard");
    setError(undefined);
    setStatusNotice(undefined);
    api
      .discardDocPublicationDraft(doc.ref)
      .then((next) => {
        applyServerState(next);
        setForm(initialFormFor(next, doc, sourceContent));
        setBaseRevision(0);
        setSourceVersion(doc.version);
        setSaveConflict(undefined);
        setStatusNotice("Draft discarded. Any active public link was left unchanged.");
      })
      .catch((failure: unknown) => setError(messageOf(failure)))
      .finally(() => setBusy(undefined));
  };

  const onPublish = (): void => {
    if (draft === null || !publishGate.ok) return;
    setBusy("publish");
    setError(undefined);
    setStatusNotice(undefined);
    api
      .publishDocPreview(doc.ref, {
        draft_revision: draft.revision,
        content_sha256: draft.content_sha256,
        approval_nonce: draft.approval_nonce,
        ...(draft.preflight.warnings_sha256 !== null && warningsAcknowledged
          ? { acknowledged_warnings_sha256: draft.preflight.warnings_sha256 }
          : {}),
      })
      .then((next) => {
        applyServerState(next);
        setWarningsAcknowledged(false);
        setPreviewConfirmed(false);
        setConfirmingRevoke(false);
        setStatusNotice(
          next.published === null
            ? "Public preview published."
            : `Published edition #${next.published.publication_number} (from v${next.published.source_version}).`,
        );
      })
      .catch((failure: unknown) => {
        if (
          failure instanceof ApiError &&
          (failure.code === "PUBLICATION_WARNINGS_UNCONFIRMED" || failure.code === "PUBLICATION_BLOCKED")
        ) {
          const details = failure.body as Partial<PublicationPreflightRefusalDetails> | undefined;
          if (details?.preflight !== undefined) {
            queries.setQueryData<DocPublicationStateResponse>(["docs", "publication", doc.ref], (current) =>
              current === undefined || current.draft === null
                ? current
                : { ...current, draft: { ...current.draft, preflight: details.preflight! } },
            );
          }
          setWarningsAcknowledged(false);
          setPreviewConfirmed(false);
        }
        setError(messageOf(failure));
        void queries.invalidateQueries({ queryKey: ["docs", "publication", doc.ref] });
      })
      .finally(() => setBusy(undefined));
  };

  const onRevoke = (): void => {
    setBusy("revoke");
    setError(undefined);
    setStatusNotice(undefined);
    api
      .revokeDocPublicLink(doc.ref)
      .then((next) => {
        applyServerState(next);
        setConfirmingRevoke(false);
        setStatusNotice("Public link revoked. The old link now returns 404.");
      })
      .catch((failure: unknown) => setError(messageOf(failure)))
      .finally(() => setBusy(undefined));
  };

  const onCopyLink = (): void => {
    if (liveUrl === null) return;
    void navigator.clipboard?.writeText(liveUrl).then(() => {
      setCopied(true);
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopied(false), 2_000);
    });
  };

  const onCopyTxtLink = (): void => {
    if (liveTxtUrl === null) return;
    void navigator.clipboard?.writeText(liveTxtUrl).then(() => {
      setCopiedTxt(true);
      clearTimeout(copyTxtTimerRef.current);
      copyTxtTimerRef.current = setTimeout(() => setCopiedTxt(false), 2_000);
    });
  };

  const previewHtml = draft?.preview_html ?? state.published?.preview_html ?? null;
  const previewFrameSrc =
    previewHtml === null ? null : `data:text/html;charset=utf-8,${encodeURIComponent(previewHtml)}`;

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-4 py-4 md:px-6">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2 border-b border-ink-200 pb-3 dark:border-ink-800">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-base font-semibold">Public preview for {doc.ref}</h2>
          {state.public_link !== null && state.published !== null ? (
            <span className={`${CHIP} ${TONE.emerald}`}>Live · edition #{state.published.publication_number}</span>
          ) : (
            <span className={`${CHIP} ${TONE.neutral}`}>Not published</span>
          )}
        </div>
        <button type="button" className={OUTLINE_BUTTON} onClick={onClose}>
          Back to Doc
        </button>
      </div>

      {/* Live link status banner */}
      <section
        aria-label="Live public link status"
        className="mb-4 rounded-lg border border-ink-200 bg-white p-3.5 shadow-xs dark:border-ink-800 dark:bg-ink-950/60"
      >
        {state.public_link !== null && state.published !== null ? (
          <div className="space-y-2.5">
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <span className="font-medium">
                Edition #{state.published.publication_number} approved by @{state.published.approved_by}
              </span>
              <span className="text-xs text-ink-500">
                from {doc.ref} v{state.published.source_version} · {formatTime(state.published.approved_at)}
              </span>
            </div>
            {state.doc_version > state.published.source_version && (
              <p className="rounded-md bg-amber-50 px-2.5 py-1.5 text-xs text-amber-900 dark:bg-amber-950/60 dark:text-amber-200">
                Source {doc.ref} is now at v{state.doc_version}. External readers still see approved edition #{state.published.publication_number} (from v
                {state.published.source_version}) until you save and publish an update.
              </p>
            )}
            {liveUrl !== null ? (
              <div className="flex flex-wrap items-center gap-2">
                <input
                  aria-label="Public preview URL"
                  readOnly
                  value={liveUrl}
                  onFocus={(event) => event.currentTarget.select()}
                  className={`${FIELD} w-full min-w-0 flex-1 font-mono text-base sm:w-auto sm:min-w-60 sm:text-xs`}
                />
                <button type="button" className={OUTLINE_BUTTON} onClick={onCopyLink}>
                  {copied ? "Copied" : "Copy link"}
                </button>
                <a href={liveUrl} target="_blank" rel="noopener noreferrer" className={OUTLINE_BUTTON}>
                  Open
                </a>
                {liveTxtUrl !== null && (
                  <>
                    <button type="button" className={QUIET_BUTTON} onClick={onCopyTxtLink}>
                      {copiedTxt ? "Copied .txt" : "Copy .txt"}
                    </button>
                    <a
                      href={liveTxtUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      aria-label="Open plain-text .txt preview"
                      title="Open plain-text RFC memo (.txt)"
                      className={`${QUIET_BUTTON} font-mono`}
                    >
                      .txt
                    </a>
                  </>
                )}
                {state.can_publish && !confirmingRevoke && (
                  <button
                    ref={revokeButtonRef}
                    type="button"
                    className={DANGER_BUTTON}
                    disabled={busy !== undefined}
                    onClick={() => setConfirmingRevoke(true)}
                  >
                    Revoke link
                  </button>
                )}
              </div>
            ) : (
              <p className="text-xs text-ink-500">Public link URL is visible only to a human workspace owner.</p>
            )}
            {confirmingRevoke && state.can_publish && (
              <div className="flex flex-wrap items-center gap-2 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-900 dark:border-red-900 dark:bg-red-950/50 dark:text-red-200">
                <span className="flex-1">
                  Revoke this link immediately? The next request returns 404. Republishing later generates a brand-new link.
                </span>
                <button type="button" className={DANGER_BUTTON} disabled={busy !== undefined} onClick={onRevoke}>
                  {busy === "revoke" ? "Revoking…" : "Confirm revoke"}
                </button>
                <button type="button" className={QUIET_BUTTON} disabled={busy !== undefined} onClick={cancelConfirmRevoke}>
                  Cancel
                </button>
              </div>
            )}
          </div>
        ) : (
          <div className="flex flex-wrap items-center justify-between gap-2 text-sm text-ink-600 dark:text-ink-300">
            <p>No active public link. Only workspace members who can see {doc.ref} can read it.</p>
            {state.latest_publication !== null && (
              <p className="text-xs text-ink-500">
                Previous approved edition: #{state.latest_publication.publication_number} (from v{state.latest_publication.source_version}, not publicly linked).
              </p>
            )}
          </div>
        )}
      </section>

      {error !== undefined && (
        <p role="alert" className={`${ALERT} mb-3 rounded-md border border-red-200 bg-red-50 px-3 py-2 dark:border-red-900 dark:bg-red-950/40`}>
          {error}
        </p>
      )}
      {statusNotice !== undefined && (
        <p role="status" className="mb-3 rounded-md border border-ink-200 bg-ink-100/70 px-3 py-2 text-xs text-ink-700 dark:border-ink-700 dark:bg-ink-800/60 dark:text-ink-200">
          {statusNotice}
        </p>
      )}

      <div className="grid min-w-0 gap-6 lg:grid-cols-2">
        {/* Left column: Step 1 — Section picker & draft editor */}
        <section aria-label="Step 1: Select sections and edit draft" className="flex min-w-0 flex-col gap-4">
          <div className="rounded-lg border border-ink-200 bg-white p-3.5 dark:border-ink-800 dark:bg-ink-950/40">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-sm font-semibold">1. Select sections from {doc.ref} v{doc.version}</h3>
              <button type="button" className={QUIET_BUTTON} onClick={() => setShowSectionPicker((shown) => !shown)}>
                {showSectionPicker ? "Hide" : "Show"} ({sections.length})
              </button>
            </div>
            {showSectionPicker && (
              <div className="mt-2.5 space-y-2">
                {sections.length === 0 ? (
                  <p className="text-xs text-ink-500">Source Doc has no text yet. Write the public draft directly below.</p>
                ) : (
                  <>
                    <div className="max-h-48 space-y-1 overflow-y-auto rounded-md border border-ink-200 p-2 dark:border-ink-800">
                      {sections.map((section) => (
                        <label
                          key={section.id}
                          style={{ paddingLeft: `${Math.max(0, section.level - 1) * 14}px` }}
                          className="flex cursor-pointer items-center gap-2 rounded px-1.5 py-1 text-xs hover:bg-ink-100 dark:hover:bg-ink-800/60"
                        >
                          <input
                            type="checkbox"
                            checked={selectedSectionIds.has(section.id)}
                            onChange={() => toggleSection(section.id)}
                          />
                          <span className="min-w-0 flex-1 truncate font-medium">{section.heading}</span>
                          <span className="shrink-0 text-ink-400 tabular-nums">{section.lineCount} lines</span>
                        </label>
                      ))}
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <button type="button" className={OUTLINE_BUTTON} onClick={loadSelectedSections} disabled={busy !== undefined}>
                        Load selected into draft
                      </button>
                      <button
                        type="button"
                        className={QUIET_BUTTON}
                        onClick={() => setSelectedSectionIds(new Set(sections.map((section) => section.id)))}
                      >
                        Select all
                      </button>
                      <button type="button" className={QUIET_BUTTON} onClick={() => setSelectedSectionIds(new Set())}>
                        Clear
                      </button>
                    </div>
                  </>
                )}
              </div>
            )}
          </div>

          <form onSubmit={onSaveDraft} className="flex flex-col gap-3 rounded-lg border border-ink-200 bg-white p-3.5 dark:border-ink-800 dark:bg-ink-950/40">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-semibold">Edit external draft</h3>
              {draft !== null && (
                <span className="font-mono text-[11px] text-ink-500">
                  rev #{draft.revision} · {draft.content_sha256.slice(0, 10)} · by @{draft.updated_by}
                </span>
              )}
            </div>

            <label className="flex flex-col gap-1 text-xs font-medium text-ink-600 dark:text-ink-300">
              Public title
              <input
                aria-label="Public title"
                className={FIELD}
                maxLength={MAX_DOC_TITLE_LENGTH}
                value={form.title}
                onChange={(event) => updateForm({ title: event.target.value })}
              />
            </label>

            <label className="flex flex-col gap-1 text-xs font-medium text-ink-600 dark:text-ink-300">
              Public byline (optional)
              <input
                aria-label="Public byline"
                placeholder="Optional, e.g. Pier Team (leave blank to omit)"
                className={FIELD}
                maxLength={MAX_PUBLICATION_BYLINE_LENGTH}
                value={form.byline}
                onChange={(event) => updateForm({ byline: event.target.value })}
              />
            </label>

            <label className="flex flex-col gap-1 text-xs font-medium text-ink-600 dark:text-ink-300">
              Public Markdown body
              <textarea
                aria-label="Public Markdown body"
                rows={16}
                maxLength={MAX_DOC_CONTENT_LENGTH}
                className={`${FIELD} font-mono text-base leading-relaxed sm:text-xs`}
                value={form.content}
                onChange={(event) => updateForm({ content: event.target.value })}
              />
            </label>

            {saveConflict !== undefined && (
              <div
                role="alert"
                className="space-y-2 rounded-md border border-amber-300 bg-amber-50 p-2.5 text-xs text-amber-950 dark:border-amber-800 dark:bg-amber-950/60 dark:text-amber-100"
              >
                <p className="font-medium">
                  Draft changed while you were editing (your edits started from {baseRevision === 0 ? "a new draft" : `rev #${baseRevision}`};{" "}
                  {saveConflict.currentRevision === null ? "the saved draft was discarded" : `latest is rev #${saveConflict.currentRevision}`}).
                </p>
                <p>Your local edits were kept below. Review the latest saved draft on the right before deciding how to proceed.</p>
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    className={OUTLINE_BUTTON}
                    disabled={busy !== undefined}
                    onClick={() => {
                      setForm(initialFormFor(state, doc, sourceContent));
                      setBaseRevision(state.draft?.revision ?? 0);
                      setSourceVersion(state.draft?.source_version ?? doc.version);
                      setSaveConflict(undefined);
                      setWarningsAcknowledged(false);
                      setPreviewConfirmed(false);
                      setStatusNotice(
                        state.draft === null
                          ? "Cleared conflict and reloaded from source Doc."
                          : `Reloaded latest saved draft rev #${state.draft.revision}.`,
                      );
                    }}
                  >
                    {state.draft === null ? "Reload from source" : `Reload latest draft (rev #${state.draft.revision})`}
                  </button>
                  <button
                    type="button"
                    className={PRIMARY_BUTTON}
                    disabled={busy !== undefined || form.title.trim() === ""}
                    onClick={() => saveDraft(state.draft?.revision ?? saveConflict.currentRevision ?? 0)}
                  >
                    {state.draft === null
                      ? "Save my edits as new draft"
                      : `Save my edits over rev #${state.draft.revision}`}
                  </button>
                </div>
              </div>
            )}

            {dirty && saveConflict === undefined && (
              <p className="text-xs text-amber-800 dark:text-amber-300">
                Unsaved edits. Save the draft to re-run server preflight and refresh the visitor preview before publishing.
              </p>
            )}

            <div className="flex flex-wrap items-center gap-2">
              <button type="submit" className={PRIMARY_BUTTON} disabled={busy !== undefined || form.title.trim() === ""}>
                {busy === "save" ? "Saving & checking…" : "Save draft & run preflight"}
              </button>
              {draft !== null && (dirty || baseRevision !== draft.revision) && (
                <button
                  type="button"
                  className={OUTLINE_BUTTON}
                  disabled={busy !== undefined}
                  onClick={() => {
                    setForm({ title: draft.title, content: draft.content, byline: draft.byline ?? "" });
                    setBaseRevision(draft.revision);
                    setSourceVersion(draft.source_version);
                    setSaveConflict(undefined);
                    setWarningsAcknowledged(false);
                    setPreviewConfirmed(false);
                    setStatusNotice(`Reloaded saved draft rev #${draft.revision}.`);
                  }}
                >
                  Reload saved draft (rev #{draft.revision})
                </button>
              )}
              {draft !== null && state.can_publish && (
                <button type="button" className={QUIET_BUTTON} disabled={busy !== undefined} onClick={onDiscardDraft}>
                  {busy === "discard" ? "Discarding…" : "Discard draft"}
                </button>
              )}
            </div>
          </form>
        </section>

        {/* Right column: Step 2 (Preflight & Visitor Preview) + Step 3 (Owner Approval) */}
        <section aria-label="Step 2 and 3: Preflight, preview, and owner approval" className="flex min-w-0 flex-col gap-4">
          <div className="rounded-lg border border-ink-200 bg-white p-3.5 dark:border-ink-800 dark:bg-ink-950/40">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-semibold">2. Server preflight</h3>
              {draft !== null && (
                <div className="flex items-center gap-1.5">
                  {blockingFindings.length > 0 && (
                    <span className={`${CHIP} ${TONE.rose}`}>{blockingFindings.length} blocking</span>
                  )}
                  {warningFindings.length > 0 && (
                    <span className={`${CHIP} ${TONE.amber}`}>{warningFindings.length} warning{warningFindings.length === 1 ? "" : "s"}</span>
                  )}
                  {blockingFindings.length === 0 && warningFindings.length === 0 && (
                    <span className={`${CHIP} ${TONE.emerald}`}>Clear</span>
                  )}
                </div>
              )}
            </div>

            {draft === null ? (
              <p className="mt-2 text-xs text-ink-500">Save a draft on the left to run server preflight and inspect the visitor HTML.</p>
            ) : (
              <div className="mt-2.5 space-y-2.5">
                {draft.preflight.findings.length === 0 ? (
                  <p className="text-xs text-emerald-800 dark:text-emerald-300">
                    No credentials, attachment URLs, local paths, emails, internal hosts, or private references detected in this draft.
                  </p>
                ) : (
                  <ul className="max-h-56 space-y-1.5 overflow-y-auto">
                    {draft.preflight.findings.map((finding, index) => (
                      <li
                        key={`${finding.rule}-${finding.field}-${finding.line ?? "x"}-${index}`}
                        className={`rounded-md border px-2.5 py-1.5 text-xs ${
                          finding.severity === "block"
                            ? "border-rose-200 bg-rose-50 text-rose-900 dark:border-rose-900 dark:bg-rose-950/50 dark:text-rose-200"
                            : "border-amber-200 bg-amber-50 text-amber-900 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-200"
                        }`}
                      >
                        <div className="flex flex-wrap items-center gap-1.5 font-medium">
                          <span>{finding.severity === "block" ? "Blocked" : "Warning"}</span>
                          <span>· {RULE_LABEL[finding.rule]}</span>
                          <span className="font-normal opacity-80">
                            ({FIELD_LABEL[finding.field]}
                            {finding.line !== null ? `, line ${finding.line}` : ""})
                          </span>
                        </div>
                        <p className="mt-0.5">{finding.message}</p>
                        <p className="mt-0.5 font-mono text-[11px] break-all opacity-90">{finding.excerpt}</p>
                      </li>
                    ))}
                  </ul>
                )}

                {(draft.preflight.degraded_links.length > 0 || draft.preflight.degraded_images.length > 0) && (
                  <details className="rounded-md border border-ink-200 px-2.5 py-1.5 text-xs text-ink-600 dark:border-ink-800 dark:text-ink-300">
                    <summary className="font-medium">
                      Links & images degraded to plain text ({draft.preflight.degraded_links.length} link
                      {draft.preflight.degraded_links.length === 1 ? "" : "s"}, {draft.preflight.degraded_images.length} image
                      {draft.preflight.degraded_images.length === 1 ? "" : "s"})
                    </summary>
                    <ul className="mt-1.5 space-y-1 font-mono text-[11px]">
                      {draft.preflight.degraded_links.map((item, idx) => (
                        <li key={`link-${idx}`} className="break-all">
                          [link{item.line !== null ? ` L${item.line}` : ""}] {item.label || "(empty)"} → {item.target}
                        </li>
                      ))}
                      {draft.preflight.degraded_images.map((item, idx) => (
                        <li key={`img-${idx}`} className="break-all">
                          [image{item.line !== null ? ` L${item.line}` : ""}] {item.label || "(no alt)"} → {item.target}
                        </li>
                      ))}
                    </ul>
                  </details>
                )}
              </div>
            )}
          </div>

          <div className="rounded-lg border border-ink-200 bg-white p-3.5 dark:border-ink-800 dark:bg-ink-950/40">
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-semibold">Visitor preview</h3>
              <span className="text-[11px] text-ink-500">Exact static HTML + .txt twin · noindex · no scripts or remote assets</span>
            </div>
            {previewFrameSrc === null ? (
              <p className="py-10 text-center text-xs text-ink-500">Save a draft to render the exact visitor page.</p>
            ) : (
              <iframe
                sandbox=""
                src={previewFrameSrc}
                title={`Visitor preview of ${doc.ref}`}
                className="h-[26rem] w-full rounded-md border border-ink-200 bg-white dark:border-ink-700"
              />
            )}
          </div>

          <div className="rounded-lg border border-ink-200 bg-white p-3.5 dark:border-ink-800 dark:bg-ink-950/40">
            <h3 className="text-sm font-semibold">3. Owner approval & publish</h3>
            <p className="mt-1.5 text-xs text-ink-600 dark:text-ink-300">
              Anyone with the public link can read this approved version without signing in or giving an email (responses send{" "}
              <code className="font-mono">X-Robots-Tag: noindex</code> and <code className="font-mono">Cache-Control: no-store</code>). Copies that
              recipients have already saved cannot be recalled after you revoke the link.
            </p>

            {!state.can_publish ? (
              <p className="mt-2.5 text-xs font-medium text-ink-500">Only a human workspace owner can approve, publish, update, or revoke public previews.</p>
            ) : (
              <div className="mt-3 space-y-2.5">
                {draft !== null && warningFindings.length > 0 && (
                  <label className="flex cursor-pointer items-start gap-2 text-xs text-amber-900 dark:text-amber-200">
                    <input
                      type="checkbox"
                      className="mt-0.5"
                      checked={warningsAcknowledged}
                      disabled={dirty || blockingFindings.length > 0 || busy !== undefined}
                      onChange={(event) => setWarningsAcknowledged(event.target.checked)}
                    />
                    <span>
                      I reviewed all {warningFindings.length} preflight warning{warningFindings.length === 1 ? "" : "s"} and confirm nothing private remains.
                    </span>
                  </label>
                )}

                <label className="flex cursor-pointer items-start gap-2 text-xs text-ink-800 dark:text-ink-200">
                  <input
                    type="checkbox"
                    className="mt-0.5"
                    checked={previewConfirmed}
                    disabled={draft === null || dirty || blockingFindings.length > 0 || busy !== undefined}
                    onChange={(event) => setPreviewConfirmed(event.target.checked)}
                  />
                  <span>
                    I reviewed the visitor preview above
                    {draft !== null ? ` (draft rev #${draft.revision}, digest ${draft.content_sha256.slice(0, 10)})` : ""} and approve publishing this exact
                    version.
                  </span>
                </label>

                {!publishGate.ok && <p className="text-xs text-ink-500">{publishGate.reason}</p>}

                <div className="flex flex-wrap items-center gap-2 pt-1">
                  <button type="button" className={PRIMARY_BUTTON} disabled={!publishGate.ok || busy !== undefined} onClick={onPublish}>
                    {busy === "publish"
                      ? "Publishing…"
                      : state.public_link !== null
                        ? "Update public preview"
                        : "Publish public preview"}
                  </button>
                </div>
              </div>
            )}
          </div>
        </section>
      </div>
    </div>
  );
}
