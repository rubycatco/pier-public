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

import { MAX_DOC_TITLE_LENGTH, type ConversationDto } from "@pier/shared/protocol";

import {
  arrangeDocsIndex,
  buildDocFolderTree,
  checkDocFolderInput,
  DEFAULT_DOC_INDEX_FILTER,
  docFolderTreeHas,
  flattenDocFolderTree,
  knownDocFolders,
  mergeDocLists,
  type DocFolderSelection,
  describeDocsIndexSummary,
  describeEmptyDocsFilter,
  docStepForKey,
  stepDocRef,
  type DocIndexFilter,
  type DocIndexSort,
  type DocIndexStatusFilter,
} from "../docs/docsIndex.ts";
import { isEditableTarget, isImeComposing } from "../keyboard.ts";
import { channelBareName } from "../sidebar.ts";
import { hashForDoc, hashForDocs, navigateHash, type DocsStatusTab } from "../routes.ts";
import {
  ALERT,
  BackLink,
  FIELD,
  HEADER,
  Icon,
  ICON_BUTTON_SM,
  OUTLINE_BUTTON,
  PinIcon,
  PRESSED_BUTTON,
  PRIMARY_BUTTON,
  QUIET_BUTTON,
} from "./bits.tsx";
import { useEscapeLayer } from "./KeyboardShortcuts.tsx";
import {
  DocFolderBreadcrumb,
  DocFolderField,
  DocFolderTreeNav,
  readFoldersHidden,
  writeFoldersHidden,
} from "./DocFolder.tsx";
import { DocIndexRow } from "./DocsRow.tsx";
import { reportFailure, Select, type SelectOption } from "./kit.tsx";
import {
  messageOf,
  useChannels,
  useDocInbox,
  useDocPins,
  useDocs,
  useFolderDocs,
  useInbox,
  useSession,
} from "./session.ts";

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

/** A Home as a person reads it: an archived channel's target is its id, its name being free again. */
function homeName(home: ConversationDto): string {
  return home.kind === "dm" ? home.target : `#${channelBareName(home)}`;
}

/** Where a new Doc's Home picker starts: the Home the list is filtered to, as its own target. */
function homeOfFilter(home: string, homesSeen: ReadonlyMap<string, ConversationDto>): ConversationDto | null | undefined {
  if (home === "everyone") return null;
  if (!home.startsWith("home:")) return undefined;
  return homesSeen.get(home.slice("home:".length));
}

/** Every Doc the user may see, searchable and grouped with pinned Docs on top, plus an inline form to create one. */
export function Docs({
  folder,
  status = "active",
}: {
  /** The folder `#/docs?folder=` names (`null`: `?unfiled=1`); all Docs when absent. */
  readonly folder?: string | null | undefined;
  readonly status?: DocsStatusTab | undefined;
} = {}) {
  const { api, docDrafts } = useSession();
  const queries = useQueryClient();
  const docsQuery = useDocs();
  const { effectiveDocs: workspaceDocs } = useDocPins();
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
  const hasUnreadDocs = activeDocsSummary?.has_unread === true;

  const [markingAllRead, setMarkingAllRead] = useState(false);
  const [creating, setCreating] = useState(false);
  const [title, setTitle] = useState("");
  const [newDocHome, setNewDocHome] = useState<string | null>(null);
  /** A Home the picker cannot offer as one of the channels: a direct conversation, an archived or private channel. */
  const [newDocExtraHome, setNewDocExtraHome] = useState<ConversationDto | undefined>();
  const [newDocFolder, setNewDocFolder] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  // Status and folder live in the fragment (`#/docs?folder=…&status=…`); the rest is the page's own.
  const [localFilter, setFilter] = useState<DocIndexFilter>(DEFAULT_DOC_INDEX_FILTER);
  const filter = useMemo<DocIndexFilter>(() => ({ ...localFilter, status, folder }), [folder, localFilter, status]);
  const [foldersHidden, setFoldersHidden] = useState(readFoldersHidden);

  const goTo = useCallback(
    (next: { readonly folder?: DocFolderSelection; readonly status?: DocsStatusTab }, mode: "push" | "replace") => {
      navigateHash(
        hashForDocs({
          folder: "folder" in next ? next.folder : folder,
          status: "status" in next ? next.status : status,
        }),
        mode,
      );
    },
    [folder, status],
  );
  const setStatus = useCallback((next: DocsStatusTab) => goTo({ status: next }, "replace"), [goTo]);

  // A named folder is asked of the server as well, with the Home and status it can narrow by, so Docs older
  // than the newest 200 that the workspace list leaves out are found in it (a Doc's breadcrumb leads here).
  const homeId = filter.home.startsWith("home:") ? filter.home.slice("home:".length) : undefined;
  const folderQuery = useMemo(
    () =>
      typeof folder === "string"
        ? { folder, home: homeId, status: status === "archived" ? ("archived" as const) : ("active" as const) }
        : undefined,
    [folder, homeId, status],
  );
  const { docs: folderDocs, pending: folderPending, error: folderError } = useFolderDocs(folderQuery);
  const effectiveDocs = useMemo(() => mergeDocLists(workspaceDocs, folderDocs), [folderDocs, workspaceDocs]);
  // Every Home seen while the page is open, so a Home chosen while a folder query brought its only Docs in stays
  // chosen (with its target, for New Doc) after leaving that folder.
  const homesSeenRef = useRef(new Map<string, ConversationDto>());
  const homesSeen = useMemo(() => {
    for (const doc of effectiveDocs) if (doc.home !== null) homesSeenRef.current.set(doc.home.id, doc.home);
    return new Map(homesSeenRef.current);
  }, [effectiveDocs]);

  const newDocButtonRef = useRef<HTMLButtonElement>(null);
  const titleInputRef = useRef<HTMLInputElement>(null);
  const pendingFocusNewDocButtonRef = useRef(false);
  const pendingFocusTitleInputRef = useRef(false);
  const rowRefs = useRef(new Map<string, HTMLAnchorElement>());
  const focusedRef = useRef<string | undefined>(undefined);

  const isLoaded = docsQuery.data !== undefined;
  const isEmptyWorkspace = isLoaded && effectiveDocs.length === 0;
  const showCreateCard = creating || isEmptyWorkspace;
  const folders = useMemo(() => knownDocFolders(effectiveDocs), [effectiveDocs]);

  // With no Docs yet the form is shown without New Doc being pressed: it starts in the folder the address names.
  useEffect(() => {
    if (isEmptyWorkspace && !creating) setNewDocFolder(typeof folder === "string" ? folder : "");
  }, [creating, folder, isEmptyWorkspace]);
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
        keptHome: homeId === undefined ? undefined : homesSeen.get(homeId),
      }),
    [draftRefs, effectiveDocs, filter, homeId, homesSeen, inboxByRef],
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

  const newDocFolderCheck = checkDocFolderInput(newDocFolder);
  const newDocHomeArchived =
    newDocHome !== null && newDocExtraHome?.target === newDocHome && newDocExtraHome.archived_at != null;

  /** Opens the form in the place the list shows: its Home and its folder. */
  const openCreateCard = (): void => {
    const home = homeOfFilter(filter.home, homesSeen) ?? null;
    setNewDocHome(home === null ? null : home.target);
    setNewDocExtraHome(home !== null && !channels.some((channel) => channel.target === home.target) ? home : undefined);
    setNewDocFolder(typeof folder === "string" ? folder : "");
    setError(undefined);
    pendingFocusTitleInputRef.current = true;
    setCreating(true);
  };

  const onCreate = (event: FormEvent): void => {
    event.preventDefault();
    if (title.trim() === "" || busy) return;
    if (!newDocFolderCheck.ok || newDocHomeArchived) return;
    setBusy(true);
    setError(undefined);
    api
      .createDoc({
        title: title.trim(),
        content: "",
        ...(newDocHome === null ? {} : { home: newDocHome }),
        ...(newDocFolderCheck.folder === null ? {} : { folder: newDocFolderCheck.folder }),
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
    // A named folder's archives may be older than the list holds, asked of the server only on that tab: always offer it.
    ...(arranged.counts.totalArchived > 0 || filter.status === "archived" || typeof folder === "string"
      ? [{ value: "archived" as const, label: "Archived", count: arranged.counts.archived }]
      : []),
  ];

  const effectiveHomeFilter =
    filter.home === "all" || arranged.homeOptions.some((option) => option.value === filter.home) ? filter.home : "all";

  const folderTree = useMemo(
    () => buildDocFolderTree(effectiveDocs, { home: effectiveHomeFilter, status }),
    [effectiveDocs, effectiveHomeFilter, status],
  );
  const hasFolders = folders.length > 0 || folder !== undefined;
  const showTree = isLoaded && !isEmptyWorkspace && hasFolders && !foldersHidden;
  const hideFolders = (hidden: boolean): void => {
    writeFoldersHidden(hidden);
    setFoldersHidden(hidden);
  };
  const folderPickerValue = folder === undefined ? "all" : folder === null ? "unfiled" : `folder:${folder}`;
  const folderPickerOptions = useMemo<readonly SelectOption<string>[]>(() => {
    const options: SelectOption<string>[] = [{ value: "all", label: `All folders (${folderTree.total})` }];
    for (const option of flattenDocFolderTree(folderTree)) {
      options.push({ value: `folder:${option.path}`, label: `${option.path} (${option.count})` });
    }
    // The folder named in the address stays choosable after the tree has lost it (moved away, other Home or tab).
    if (typeof folder === "string" && !docFolderTreeHas(folderTree, folder)) {
      options.push({ value: `folder:${folder}`, label: `${folder} (0)` });
    }
    if (folderTree.unfiled > 0 || folder === null) options.push({ value: "unfiled", label: `Unfiled (${folderTree.unfiled})` });
    return options;
  }, [folder, folderTree]);

  const newDocHomeOptions = useMemo<readonly SelectOption<string | null>[]>(
    () => [
      { value: null, label: "For everyone" },
      ...channels.map((channel) => ({ value: channel.target, label: `In ${channel.target}` })),
      ...(newDocExtraHome === undefined || channels.some((channel) => channel.target === newDocExtraHome.target)
        ? []
        : [
            {
              value: newDocExtraHome.target,
              label: `In ${homeName(newDocExtraHome)}${newDocExtraHome.archived_at != null ? " (archived)" : ""}`,
            },
          ]),
    ],
    [channels, newDocExtraHome],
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
                  openCreateCard();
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
        <div className="flex w-full gap-6 px-3 py-3 sm:px-5 sm:py-4">
          {showTree && (
            <aside className="sticky top-0 hidden max-h-[calc(100dvh-7rem)] w-56 shrink-0 self-start overflow-y-auto md:block">
              <DocFolderTreeNav tree={folderTree} selection={folder} status={status} onHide={() => hideFolders(true)} />
            </aside>
          )}
          <div className="min-w-0 flex-1 space-y-3.5">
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
                <DocFolderField
                  label="Folder of the new Doc"
                  value={newDocFolder}
                  onChange={setNewDocFolder}
                  folders={folders}
                  disabled={busy}
                  className="basis-44"
                  inputClassName={FIELD}
                />
                {newDocHomeOptions.length > 1 && (
                  <Select
                    label="Home channel of the new Doc"
                    value={newDocHome}
                    options={newDocHomeOptions}
                    onChange={setNewDocHome}
                    disabled={busy}
                    className={`${FIELD} max-w-full min-w-36`}
                  />
                )}
                <button
                  type="submit"
                  className={PRIMARY_BUTTON}
                  disabled={busy || title.trim() === "" || !newDocFolderCheck.ok || newDocHomeArchived}
                >
                  {busy ? "Creating…" : "Create"}
                </button>
                {!isEmptyWorkspace && (
                  <button type="button" className={QUIET_BUTTON} disabled={busy} onClick={closeCreateCard}>
                    Cancel
                  </button>
                )}
              </div>
              {newDocHomeArchived && (
                <p role="alert" className={`${ALERT} mt-2`}>
                  {newDocExtraHome === undefined ? newDocHome : homeName(newDocExtraHome)} is archived: choose another Home for the
                  new Doc.
                </p>
              )}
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
                {folder !== undefined && <DocFolderBreadcrumb folder={folder} status={status} current />}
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
                  {hasFolders && (
                    <Select
                      label="Filter Docs by folder"
                      value={folderPickerValue}
                      options={folderPickerOptions}
                      onChange={(value) =>
                        goTo(
                          { folder: value === "all" ? undefined : value === "unfiled" ? null : value.slice("folder:".length) },
                          "push",
                        )
                      }
                      className={`${FIELD} max-w-full min-w-36 ${foldersHidden ? "" : "md:hidden"}`}
                    />
                  )}
                  {hasFolders && foldersHidden && (
                    <button type="button" className={`${QUIET_BUTTON} max-md:hidden`} onClick={() => hideFolders(false)}>
                      <Icon name="folder" className="size-3.5" />
                      <span>Show folders</span>
                    </button>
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
                          onClick={() => setStatus(tab.value)}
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

              {folderError !== null && (
                <p role="alert" className={ALERT}>
                  Older Docs in this folder could not be loaded: {messageOf(folderError)}
                </p>
              )}
              {waitingForDocInbox || (folderPending && arranged.totalVisible === 0) ? (
                <p className="p-2 text-sm text-ink-500">
                  {waitingForDocInbox && docInbox.error !== null ? messageOf(docInbox.error) : "Loading…"}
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
                          if (filter.query.trim() !== "") setFilter((current) => ({ ...current, unreadOnly: false }));
                          setStatus("archived");
                        } else if (emptyNotice.action === "all_folders") {
                          goTo({ folder: undefined }, "push");
                        } else {
                          setFilter((current) => ({ ...DEFAULT_DOC_INDEX_FILTER, sort: current.sort }));
                          navigateHash(hashForDocs(), "replace");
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
                          <DocIndexRow key={row.doc.id} row={row} shownFolder={folder} onRegisterRow={registerRow} />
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
                          <DocIndexRow key={row.doc.id} row={row} shownFolder={folder} onRegisterRow={registerRow} />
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
      </div>
    </>
  );
}
