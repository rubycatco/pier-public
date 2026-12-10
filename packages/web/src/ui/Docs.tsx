import { useQueryClient } from "@tanstack/react-query";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type FormEvent,
} from "react";

import { MAX_DOC_TITLE_LENGTH } from "@pier/shared/protocol";

import {
  arrangeDocsIndex,
  DEFAULT_DOC_INDEX_FILTER,
  describeDocsIndexSummary,
  describeEmptyDocsFilter,
  docStepForKey,
  stepDocRef,
  type DocIndexFilter,
  type DocIndexRowView,
  type DocIndexSort,
  type DocIndexStatusFilter,
} from "../docs/docsIndex.ts";
import { isEditableTarget, isImeComposing } from "../keyboard.ts";
import { hashForDoc } from "../routes.ts";
import {
  ALERT,
  BackLink,
  ChannelIcon,
  CHIP,
  FIELD,
  formatTime,
  HEADER,
  Icon,
  ICON_BUTTON_SM,
  OUTLINE_BUTTON,
  PinIcon,
  PRESSED_BUTTON,
  PRIMARY_BUTTON,
  QUIET_BUTTON,
  REF,
  TONE,
  UnreadBadge,
} from "./bits.tsx";
import { useEscapeLayer } from "./KeyboardShortcuts.tsx";
import { reportFailure, Select, type SelectOption } from "./kit.tsx";
import { messageOf, useChannels, useDocInbox, useDocPins, useDocs, useInbox, useSession } from "./session.ts";

const STATUS_TONE = { working: TONE.sea, settled: TONE.emerald, archived: TONE.neutral } as const;

const OPEN_BLOCKING_LAYER_SELECTOR =
  '[role="dialog"][aria-modal="true"]:not([data-closed]), [role="menu"]:not([data-closed]), [role="listbox"][data-open]';

const SORT_OPTIONS: readonly SelectOption<DocIndexSort>[] = [
  { value: "updated", label: "Recently updated" },
  { value: "newest", label: "Newest" },
];

function PlusIcon() {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      className="size-3.5 shrink-0"
    >
      <path d="M12 5v14M5 12h14" />
    </svg>
  );
}

function SearchIcon() {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      className="pointer-events-none size-4 shrink-0 text-ink-400 dark:text-ink-500"
    >
      <circle cx={11} cy={11} r={7} />
      <path d="M20 20l-3.8-3.8" />
    </svg>
  );
}

function rowSurfaceClass(row: DocIndexRowView): string {
  if (row.needsMe) {
    return "border-l-amber-500 bg-amber-50/35 hover:bg-amber-50/70 dark:bg-amber-950/20 dark:hover:bg-amber-950/35";
  }
  if (row.hasUnread) {
    return "border-l-signal-500 bg-white hover:bg-ink-50/90 dark:bg-ink-900/60 dark:hover:bg-ink-800/75";
  }
  return "border-l-transparent bg-white hover:bg-ink-50/85 dark:bg-transparent dark:hover:bg-ink-800/45";
}

function DocIndexRow({
  row,
  onRegisterRow,
}: {
  readonly row: DocIndexRowView;
  onRegisterRow(ref: string, element: HTMLAnchorElement | null): void;
}) {
  const { doc } = row;
  return (
    <li>
      <a
        ref={(element) => onRegisterRow(doc.ref, element)}
        href={hashForDoc(doc.ref)}
        data-doc-row={doc.ref}
        className={`block min-h-11 border-l-[3px] px-3 py-2.5 transition-colors focus-visible:-outline-offset-2 ${rowSurfaceClass(row)}`}
      >
        <div className="flex min-w-0 items-center gap-2.5">
          <span className="w-13 shrink-0">
            <span className={REF}>{doc.ref}</span>
          </span>
          <span
            className={`min-w-0 flex-1 truncate text-sm ${
              row.hasUnread
                ? "font-semibold text-ink-950 dark:text-white"
                : "font-medium text-ink-900 dark:text-ink-100"
            }`}
          >
            {doc.title}
          </span>
          <span className="flex shrink-0 items-center gap-1.5">
            {row.hasDraft && <span className={`${CHIP} ${TONE.amber}`}>draft</span>}
            {doc.public_preview_active === true && <span className={`${CHIP} ${TONE.emerald}`}>public</span>}
            <span className={`${CHIP} ${STATUS_TONE[doc.status]}`}>{doc.status}</span>
            <UnreadBadge unread={row.unread} />
          </span>
        </div>
        <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-ink-500 sm:pl-15.5 dark:text-ink-400">
          {doc.home !== null ? (
            <span className="inline-flex max-w-44 min-w-0 items-center gap-0.5">
              <ChannelIcon
                kind={row.isPrivateHome ? "private" : "channel"}
                className="size-3 shrink-0 text-ink-400 dark:text-ink-500"
              />
              <span className="truncate">{row.homeLabel}</span>
              {doc.home.archived_at != null && <span className="shrink-0 text-ink-400 dark:text-ink-500">(archived)</span>}
              {row.isPrivateHome && <span className="sr-only"> (private channel)</span>}
            </span>
          ) : (
            <span>Everyone</span>
          )}
          <span className="inline-flex items-center gap-1.5 font-mono text-[11px] tabular-nums">
            <span aria-hidden="true" className="font-sans text-ink-300 dark:text-ink-600">
              ·
            </span>
            <span>
              v{doc.version}
              {doc.status === "working" && doc.settled_version !== null ? ` (settled v${doc.settled_version})` : ""}
            </span>
          </span>
          <span className="inline-flex min-w-0 items-center gap-1.5">
            <span aria-hidden="true" className="text-ink-300 dark:text-ink-600">
              ·
            </span>
            <span className="max-w-36 truncate">@{doc.created_by}</span>
          </span>
          {doc.open_comments > 0 && (
            <span className="inline-flex items-center gap-1.5">
              <span aria-hidden="true" className="text-ink-300 dark:text-ink-600">
                ·
              </span>
              <span className={row.needsMe ? "font-medium text-amber-700 dark:text-amber-400" : ""}>
                {doc.open_comments} open {doc.open_comments === 1 ? "comment" : "comments"}
              </span>
            </span>
          )}
          <span className="ml-auto shrink-0 font-mono text-[11px] text-ink-400 tabular-nums dark:text-ink-500">
            {formatTime(doc.updated_at)}
          </span>
        </div>
      </a>
    </li>
  );
}

/** Every Doc the user may see, searchable and grouped with pinned Docs on top, plus an inline form to create one. */
export function Docs() {
  const { api, docDrafts, me } = useSession();
  const queries = useQueryClient();
  const docsQuery = useDocs();
  const { effectiveDocs } = useDocPins();
  const channels = useChannels().data?.channels ?? [];
  const inboxResponse = useInbox().data;
  const docInbox = useDocInbox();
  const docInboxResponse = docInbox.data;
  const draftRevision = useSyncExternalStore(docDrafts.subscribe, docDrafts.getRevision);

  const inboxByRef = useMemo(() => {
    const byRef = new Map<string, NonNullable<typeof inboxResponse>["entries"][number]>();
    for (const entry of inboxResponse?.entries ?? []) {
      if (entry.conversation.kind === "doc") {
        byRef.set(entry.conversation.target.toUpperCase(), entry);
      }
    }
    for (const entry of docInboxResponse?.entries ?? []) {
      byRef.set(entry.conversation.target.toUpperCase(), entry);
    }
    return byRef;
  }, [docInboxResponse, inboxResponse]);

  const activeDocsSummary = docInboxResponse?.docs ?? inboxResponse?.docs;
  const serverHasUnreadDocs =
    activeDocsSummary?.has_unread === true ||
    (activeDocsSummary?.needs_me ?? 0) > 0 ||
    activeDocsSummary?.needs_me_capped === true;
  const hasUnreadDocs = me.kind === "human" && activeDocsSummary?.has_unread === true;

  const [markingAllRead, setMarkingAllRead] = useState(false);
  const [creating, setCreating] = useState(false);
  const [title, setTitle] = useState("");
  const [newDocHome, setNewDocHome] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [filter, setFilter] = useState<DocIndexFilter>(DEFAULT_DOC_INDEX_FILTER);

  const newDocButtonRef = useRef<HTMLButtonElement>(null);
  const titleInputRef = useRef<HTMLInputElement>(null);
  const pendingFocusNewDocButtonRef = useRef(false);
  const pendingFocusTitleInputRef = useRef(false);
  const rowRefs = useRef(new Map<string, HTMLAnchorElement>());
  const focusedRef = useRef<string | undefined>(undefined);

  const isLoaded = docsQuery.data !== undefined;
  const isEmptyWorkspace = isLoaded && effectiveDocs.length === 0;
  const showCreateCard = creating || isEmptyWorkspace;
  const lastFetchedMissingUnreadKeyRef = useRef("");

  // When an unpinned Doc older than the 200-Doc initial slice receives a Discussion-only message (`conv:updated`),
  // `docInbox` hears of it immediately; refresh `["docs", "list"]` once so `listDocs` brings its full `DocDto` in.
  useEffect(() => {
    if (!isLoaded || docInboxResponse === undefined) return;
    const loadedRefs = new Set(effectiveDocs.map((doc) => doc.ref.toUpperCase()));
    const missing = docInboxResponse.entries
      .map((entry) => entry.conversation.target.toUpperCase())
      .filter((ref) => !loadedRefs.has(ref))
      .toSorted()
      .join(",");
    if (missing === "") {
      lastFetchedMissingUnreadKeyRef.current = "";
      return;
    }
    if (lastFetchedMissingUnreadKeyRef.current === missing) return;
    lastFetchedMissingUnreadKeyRef.current = missing;
    void queries.invalidateQueries({ queryKey: ["docs", "list"] });
  }, [docInboxResponse, effectiveDocs, isLoaded, queries]);

  const closeCreateCard = useCallback(() => {
    pendingFocusNewDocButtonRef.current = true;
    setCreating(false);
    setError(undefined);
  }, []);

  useEscapeLayer(creating && !isEmptyWorkspace && !busy, closeCreateCard, "overlay");

  useLayoutEffect(() => {
    if (!showCreateCard && pendingFocusNewDocButtonRef.current) {
      pendingFocusNewDocButtonRef.current = false;
      newDocButtonRef.current?.focus({ preventScroll: true });
      return;
    }
    if (showCreateCard && pendingFocusTitleInputRef.current) {
      pendingFocusTitleInputRef.current = false;
      titleInputRef.current?.focus({ preventScroll: true });
    }
  }, [showCreateCard]);

  const draftRefs = useMemo(() => {
    void draftRevision;
    const refs = new Set<string>();
    for (const doc of effectiveDocs) {
      if (docDrafts.get(doc.ref) !== undefined) {
        refs.add(doc.ref.toUpperCase());
      }
    }
    return refs;
  }, [docDrafts, draftRevision, effectiveDocs]);

  const arranged = useMemo(
    () =>
      arrangeDocsIndex({
        docs: effectiveDocs,
        inboxByRef,
        draftRefs,
        filter,
      }),
    [draftRefs, effectiveDocs, filter, inboxByRef],
  );

  const registerRow = useCallback((ref: string, element: HTMLAnchorElement | null) => {
    if (element === null) {
      rowRefs.current.delete(ref);
    } else {
      rowRefs.current.set(ref, element);
    }
  }, []);

  // Keyboard `j`/`k` and `ArrowDown`/`ArrowUp` focus stepping across visible Doc rows.
  useEffect(() => {
    if (!isLoaded || arranged.visibleRefs.length === 0) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
      if (isImeComposing(event)) return;
      const step = docStepForKey(event.key);
      if (step === undefined) return;
      const active = document.activeElement;
      const target = event.target instanceof Element ? event.target : active;
      if (isEditableTarget(target instanceof HTMLElement ? target : target)) return;
      if (document.querySelector(OPEN_BLOCKING_LAYER_SELECTOR) !== null) return;

      const activeAttr = active instanceof HTMLElement ? (active.getAttribute("data-doc-row") ?? undefined) : undefined;
      const current = activeAttr ?? focusedRef.current;
      const next = stepDocRef(arranged.visibleRefs, current, step);
      if (next === undefined) return;
      const node = rowRefs.current.get(next);
      if (node === undefined) return;
      event.preventDefault();
      focusedRef.current = next;
      node.focus({ preventScroll: true });
      node.scrollIntoView({ block: "nearest" });
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [arranged.visibleRefs, isLoaded]);

  const markAllDocsRead = async (): Promise<void> => {
    if (markingAllRead) return;
    setMarkingAllRead(true);
    try {
      await api.markAllRead("doc");
      await queries.invalidateQueries({ queryKey: ["inbox"] });
    } catch (failure) {
      reportFailure("Could not mark Docs as read", messageOf(failure));
    } finally {
      setMarkingAllRead(false);
    }
  };

  const onCreate = (event: FormEvent): void => {
    event.preventDefault();
    if (title.trim() === "" || busy) return;
    setBusy(true);
    setError(undefined);
    api
      .createDoc({
        title: title.trim(),
        content: "",
        ...(newDocHome === null ? {} : { home: newDocHome }),
      })
      .then(({ doc }) => {
        setTitle("");
        setCreating(false);
        void queries.invalidateQueries({ queryKey: ["docs"] });
        location.hash = hashForDoc(doc.ref);
      })
      .catch((failure: unknown) => setError(messageOf(failure)))
      .finally(() => setBusy(false));
  };

  const summary = isLoaded
    ? describeDocsIndexSummary({
        totalDocs: effectiveDocs.length,
        counts: arranged.counts,
        totalVisible: arranged.totalVisible,
        filter,
      })
    : "";

  const statusTabs: readonly { readonly value: DocIndexStatusFilter; readonly label: string; readonly count: number }[] = [
    { value: "active", label: "Active", count: arranged.counts.active },
    { value: "working", label: "Working", count: arranged.counts.working },
    { value: "settled", label: "Settled", count: arranged.counts.settled },
    ...(arranged.counts.totalArchived > 0 || filter.status === "archived"
      ? [{ value: "archived" as const, label: "Archived", count: arranged.counts.archived }]
      : []),
  ];

  const effectiveHomeFilter =
    filter.home === "all" || arranged.homeOptions.some((option) => option.value === filter.home) ? filter.home : "all";

  const newDocHomeOptions = useMemo<readonly SelectOption<string | null>[]>(
    () => [
      { value: null, label: "For everyone" },
      ...channels.map((channel) => ({ value: channel.target, label: `In ${channel.target}` })),
    ],
    [channels],
  );

  const emptyNotice = useMemo(
    () => describeEmptyDocsFilter({ filter, counts: arranged.counts, serverHasUnreadDocs }),
    [arranged.counts, filter, serverHasUnreadDocs],
  );
  const showUnreadPill =
    arranged.counts.unreadInStatus > 0 ||
    filter.unreadOnly ||
    (filter.home === "all" && filter.query.trim() === "" && serverHasUnreadDocs);
  const waitingForDocInbox = filter.unreadOnly && docInboxResponse === undefined;

  return (
    <>
      <header className={HEADER}>
        <BackLink />
        <h1 className="text-[15px] font-semibold">Docs</h1>
        {summary !== "" && <span className="text-xs text-ink-400 tabular-nums dark:text-ink-500">{summary}</span>}
        <div className="ml-auto flex items-center gap-1.5">
          {hasUnreadDocs && (
            <button
              type="button"
              className={QUIET_BUTTON}
              disabled={markingAllRead}
              onClick={() => void markAllDocsRead()}
            >
              {markingAllRead ? "Marking…" : "Mark all read"}
            </button>
          )}
          {!isEmptyWorkspace && (
            <button
              ref={newDocButtonRef}
              type="button"
              aria-expanded={showCreateCard}
              className={showCreateCard ? PRESSED_BUTTON : PRIMARY_BUTTON}
              onClick={() => {
                if (showCreateCard) {
                  closeCreateCard();
                } else {
                  setError(undefined);
                  pendingFocusTitleInputRef.current = true;
                  setCreating(true);
                }
              }}
            >
              <PlusIcon />
              <span>New Doc</span>
            </button>
          )}
        </div>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto w-full max-w-4xl space-y-3.5 px-3 py-3 sm:px-5 sm:py-4">
          {showCreateCard && (
            <form
              onSubmit={onCreate}
              aria-label="Create a new Doc"
              className="rounded-lg border border-ink-200/90 bg-white p-3 shadow-xs dark:border-ink-800 dark:bg-ink-950/60"
            >
              <div className="flex flex-wrap items-center gap-2">
                <input
                  ref={titleInputRef}
                  aria-label="Title of a new Doc"
                  placeholder="New Doc title"
                  className={`${FIELD} flex-1 basis-52`}
                  maxLength={MAX_DOC_TITLE_LENGTH}
                  value={title}
                  onChange={(event) => setTitle(event.target.value)}
                />
                {channels.length > 0 && (
                  <Select
                    label="Home channel of the new Doc"
                    value={newDocHome}
                    options={newDocHomeOptions}
                    onChange={setNewDocHome}
                    disabled={busy}
                    className={`${FIELD} max-w-full min-w-36`}
                  />
                )}
                <button type="submit" className={PRIMARY_BUTTON} disabled={busy || title.trim() === ""}>
                  {busy ? "Creating…" : "Create"}
                </button>
                {!isEmptyWorkspace && (
                  <button type="button" className={QUIET_BUTTON} disabled={busy} onClick={closeCreateCard}>
                    Cancel
                  </button>
                )}
              </div>
              {error !== undefined && (
                <p role="alert" className={`${ALERT} mt-2`}>
                  {error}
                </p>
              )}
            </form>
          )}

          {!isLoaded ? (
            <p className="p-2 text-sm text-ink-500">
              {docsQuery.error === null ? "Loading…" : messageOf(docsQuery.error)}
            </p>
          ) : isEmptyWorkspace ? (
            <p className="px-2 py-8 text-center text-sm text-ink-400">
              No Docs yet. Give the first one a title above to start writing together.
            </p>
          ) : (
            <>
              <div className="space-y-2.5">
                <div className="flex flex-wrap items-center gap-2">
                  <div className="relative flex min-w-0 flex-1 basis-56 items-center">
                    <span className="pointer-events-none absolute left-2.5 flex items-center">
                      <SearchIcon />
                    </span>
                    <input
                      type="search"
                      aria-label="Search Docs"
                      placeholder="Search title, D-n, #channel, @author…"
                      value={filter.query}
                      onChange={(event) => setFilter((current) => ({ ...current, query: event.target.value }))}
                      onKeyDown={(event) => {
                        if (event.key === "Escape" && filter.query !== "" && !isImeComposing(event.nativeEvent)) {
                          event.preventDefault();
                          event.stopPropagation();
                          setFilter((current) => ({ ...current, query: "" }));
                        }
                      }}
                      className={`${FIELD} w-full pl-8 ${filter.query !== "" ? "pr-8" : ""}`}
                    />
                    {filter.query !== "" && (
                      <button
                        type="button"
                        aria-label="Clear search"
                        onClick={() => setFilter((current) => ({ ...current, query: "" }))}
                        className={`${ICON_BUTTON_SM} absolute right-1`}
                      >
                        <Icon name="close" className="size-3.5" />
                      </button>
                    )}
                  </div>
                  {arranged.homeOptions.length > 0 && (
                    <Select
                      label="Filter Docs by Home channel"
                      value={effectiveHomeFilter}
                      options={arranged.homeOptions}
                      onChange={(home) => setFilter((current) => ({ ...current, home }))}
                      className={`${FIELD} max-w-full min-w-36`}
                    />
                  )}
                  <Select
                    label="Sort Docs"
                    value={filter.sort}
                    options={SORT_OPTIONS}
                    onChange={(sort) => setFilter((current) => ({ ...current, sort }))}
                    className={`${FIELD} max-w-full min-w-40`}
                  />
                </div>

                <div className="flex flex-wrap items-center justify-between gap-1.5">
                  <div
                    role="group"
                    aria-label="Filter Docs by status"
                    className="inline-flex max-w-full flex-wrap items-center gap-0.5 rounded-md bg-ink-200/65 p-0.5 ring-1 ring-ink-300/50 ring-inset dark:bg-ink-800/80 dark:ring-ink-700/60"
                  >
                    {statusTabs.map((tab) => {
                      const active = filter.status === tab.value;
                      return (
                        <button
                          key={tab.value}
                          type="button"
                          aria-pressed={active}
                          onClick={() => setFilter((current) => ({ ...current, status: tab.value }))}
                          className={`inline-flex h-5 items-center justify-center gap-1 rounded-sm px-2 sm:px-2.5 text-xs font-medium transition-colors ${
                            active
                              ? "bg-white text-ink-900 shadow-xs ring-1 ring-ink-200/80 dark:bg-ink-700 dark:text-white dark:ring-ink-600/80"
                              : "text-ink-600 hover:text-ink-900 dark:text-ink-400 dark:hover:text-ink-100"
                          }`}
                        >
                          <span>{tab.label}</span>
                          <span
                            className={`font-mono text-[11px] tabular-nums ${
                              active ? "text-ink-500 dark:text-ink-300" : "text-ink-400 dark:text-ink-500"
                            }`}
                          >
                            {tab.count}
                          </span>
                        </button>
                      );
                    })}
                  </div>

                  {showUnreadPill && (
                    <button
                      type="button"
                      aria-pressed={filter.unreadOnly}
                      onClick={() => setFilter((current) => ({ ...current, unreadOnly: !current.unreadOnly }))}
                      className={`inline-flex h-6 items-center justify-center gap-1.5 rounded-md border px-2 sm:px-2.5 text-xs font-medium transition-colors ${
                        filter.unreadOnly
                          ? "border-amber-500/60 bg-amber-50 text-amber-950 shadow-2xs dark:border-amber-400/50 dark:bg-amber-950/50 dark:text-amber-100"
                          : "border-ink-200 bg-white text-ink-700 shadow-2xs hover:bg-ink-50 hover:text-ink-950 dark:border-ink-700 dark:bg-ink-800/70 dark:text-ink-200 dark:hover:bg-ink-800"
                      }`}
                    >
                      <span>Unread</span>
                      {arranged.counts.unreadInStatus > 0 && (
                        <span
                          className={`inline-flex min-w-4 items-center justify-center rounded px-1 text-center font-mono text-[11px] leading-4 font-semibold tabular-nums ${
                            filter.unreadOnly
                              ? "bg-amber-500 text-white"
                              : "bg-ink-200/90 text-ink-700 dark:bg-ink-700 dark:text-ink-100"
                          }`}
                        >
                          {arranged.counts.unreadInStatus}
                        </span>
                      )}
                    </button>
                  )}
                </div>
              </div>

              {waitingForDocInbox ? (
                <p className="p-2 text-sm text-ink-500">
                  {docInbox.error === null ? "Loading…" : messageOf(docInbox.error)}
                </p>
              ) : arranged.totalVisible === 0 ? (
                <div className="rounded-lg border border-dashed border-ink-200 px-4 py-10 text-center dark:border-ink-800">
                  <p className="text-sm text-ink-500 dark:text-ink-400">{emptyNotice.message}</p>
                  <div className="mt-3 flex justify-center">
                    <button
                      type="button"
                      className={OUTLINE_BUTTON}
                      onClick={() => {
                        if (emptyNotice.action === "show_archived") {
                          setFilter((current) => ({
                            ...current,
                            status: "archived",
                            ...(current.query.trim() !== "" ? { unreadOnly: false } : {}),
                          }));
                        } else {
                          setFilter((current) => ({ ...DEFAULT_DOC_INDEX_FILTER, sort: current.sort }));
                        }
                      }}
                    >
                      {emptyNotice.actionLabel}
                    </button>
                  </div>
                </div>
              ) : (
                <div className="space-y-4">
                  {arranged.pinnedRows.length > 0 && (
                    <section aria-label="Pinned Docs">
                      <h2 className="flex items-center gap-1.5 px-1 pb-1.5 text-xs font-semibold tracking-wide text-ink-500 select-none dark:text-ink-400">
                        <PinIcon pinned className="size-3 text-signal-600 dark:text-signal-400" />
                        <span>Pinned</span>
                      </h2>
                      <ul className="divide-y divide-ink-200/70 overflow-hidden rounded-lg border border-ink-200/90 bg-white shadow-xs dark:divide-ink-800/80 dark:border-ink-800 dark:bg-ink-950/55">
                        {arranged.pinnedRows.map((row) => (
                          <DocIndexRow key={row.doc.id} row={row} onRegisterRow={registerRow} />
                        ))}
                      </ul>
                    </section>
                  )}

                  {arranged.mainRows.length > 0 && (
                    <section aria-label="Docs list">
                      {arranged.pinnedRows.length > 0 && (
                        <h2 className="px-1 pb-1.5 text-xs font-semibold tracking-wide text-ink-500 select-none dark:text-ink-400">
                          {filter.status === "active"
                            ? "All active"
                            : filter.status === "working"
                              ? "Working"
                              : filter.status === "settled"
                                ? "Settled"
                                : "Archived"}
                        </h2>
                      )}
                      <ul className="divide-y divide-ink-200/70 overflow-hidden rounded-lg border border-ink-200/90 bg-white shadow-xs dark:divide-ink-800/80 dark:border-ink-800 dark:bg-ink-950/55">
                        {arranged.mainRows.map((row) => (
                          <DocIndexRow key={row.doc.id} row={row} onRegisterRow={registerRow} />
                        ))}
                      </ul>
                    </section>
                  )}
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </>
  );
}
