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

import { DOCS_LISTED_CAP, MAX_DOC_TITLE_LENGTH, type ConversationDto } from "@pier/shared/protocol";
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
  PAGE_TITLE,
  FILTER_SELECT,
  GROUP_ROWS,
  EMPTY_LIST,
  PANEL,
  GROUP_LABEL,
} from "@pier/design/bits";
import { reportFailure } from "@pier/design/kit";
import { Select, type SelectOption } from "@pier/design/kitSelect";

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
} from "../docs/docsIndex.ts";
import { docRowColumns } from "../docs/docRow.ts";
import { returningList } from "../docs/visits.ts";
import { answered } from "../kept/kept.ts";
import { isEditableTarget, isImeComposing } from "../keyboard.ts";
import { channelBareName } from "../sidebar.ts";
import { hashForDoc, hashForDocs, navigateHash, type DocsStatusTab } from "../routes.ts";
import { queryPrefix } from "../sync/queryRefresh.ts";
import { TO_CHANNELS } from "./ReturningBackLink.tsx";
import { useCompositionTracker, useEscapeLayer } from "./KeyboardShortcuts.tsx";
import {
  DocFolderBreadcrumb,
  DocFolderField,
  DocFolderTreeNav,
  readFoldersHidden,
  writeFoldersHidden,
} from "./DocFolder.tsx";
import { useDocReturn } from "./useDocReturn.ts";
import { usePageIntent } from "./pageIntents.ts";
import { DocIndexRow } from "./DocsRow.tsx";
import { DocStatusTabs, type DocStatusTab } from "./DocsStatusTabs.tsx";
import { DocsUnreadPill } from "./DocsUnreadPill.tsx";
import { CHANNEL_STRIP, ChannelViewHeading, ChannelViewPhoneLine } from "./ChannelViewHeading.tsx";
import { CalmSky } from "./PageSky.tsx";
import {
  messageOf,
  useChannels,
  useDocInbox,
  useDocPinOverrides,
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

/** The loaded Docs, searchable and grouped with pinned Docs on top, plus an inline form to create one. */
export function Docs({
  folder,
  status = "active",
  home,
}: {
  /** The folder `#/docs?folder=` names (`null`: `?unfiled=1`); all Docs when absent. */
  readonly folder?: string | null | undefined;
  readonly status?: DocsStatusTab | undefined;
  /** The channel `#/docs?home=` names (T-913): only the Docs whose Home it is. */
  readonly home?: `#${string}` | undefined;
} = {}) {
  const { api, docDrafts, refreshAfterMutation } = useSession();
  const docsQuery = useDocs();
  const workspaceDocs = useDocPinOverrides(docsQuery.data?.docs);
  const channelQuery = useChannels();
  const channels = channelQuery.data?.channels ?? [];
  const inbox = useInbox();
  const inboxResponse = inbox.data;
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

  const activeDocsSummary = docInboxResponse?.docs ?? answered(inbox)?.docs;
  const serverHasUnreadDocs =
    activeDocsSummary?.has_unread === true ||
    (activeDocsSummary?.needs_me ?? 0) > 0 ||
    activeDocsSummary?.needs_me_capped === true;
  const hasUnreadDocs = activeDocsSummary?.has_unread === true;

  const [markingAllRead, setMarkingAllRead] = useState(false);
  const [creating, setCreating] = useState(false);
  const [title, setTitle] = useState("");
  // Until the reader picks a Home or starts typing, the first Doc follows the address.
  const [chosenHome, setNewDocHome] = useState<string | null>();
  const newDocHome = chosenHome === undefined ? home ?? null : chosenHome;
  /** A Home the picker cannot offer as one of the channels: a direct conversation, an archived or private channel. */
  const [newDocExtraHome, setNewDocExtraHome] = useState<ConversationDto | undefined>();
  const [newDocFolder, setNewDocFolder] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const composition = useCompositionTracker();
  // The URL holds the folder and status. A return visit restores the other filters for this tab.
  const [visit] = useState(() => returningList(api));
  const [localFilter, setFilter] = useState<DocIndexFilter>(visit?.filter ?? DEFAULT_DOC_INDEX_FILTER);
  // A channel's Docs (T-913) keep to it whatever Home the picker last chose; one not found shows no Docs.
  const homeChannel = home === undefined ? undefined : channels.find((channel) => channel.target === home);
  const channelHome: DocIndexFilter["home"] | undefined = homeChannel === undefined ? undefined : `home:${homeChannel.id}`;
  const filter = useMemo<DocIndexFilter>(
    () => ({ ...localFilter, status, folder, ...(channelHome === undefined ? {} : { home: channelHome }) }),
    [channelHome, folder, localFilter, status],
  );
  const [foldersHidden, setFoldersHidden] = useState(readFoldersHidden);
  /** On a phone the Home, folder and sort pickers fold behind a Filter button. */
  const [phoneFiltersOpen, setPhoneFiltersOpen] = useState(false);

  const goTo = useCallback(
    (next: { readonly folder?: DocFolderSelection; readonly status?: DocsStatusTab }, mode: "push" | "replace") => {
      navigateHash(
        hashForDocs({
          folder: "folder" in next ? next.folder : folder,
          status: "status" in next ? next.status : status,
          home,
        }),
        mode,
      );
    },
    [folder, home, status],
  );
  const setStatus = useCallback((next: DocsStatusTab) => goTo({ status: next }, "replace"), [goTo]);

  // Filter by Home or folder before the server limits the list. The workspace may have 200 newer Docs.
  const homeId = filter.home.startsWith("home:") ? filter.home.slice("home:".length) : undefined;
  const folderQuery = useMemo(
    () =>
      typeof folder === "string" || homeId !== undefined
        ? { folder: folder ?? undefined, home: homeId, status: status === "archived" ? ("archived" as const) : ("active" as const) }
        : undefined,
    [folder, homeId, status],
  );
  const { docs: folderDocs, pending: folderPending, error: folderError } = useFolderDocs(folderQuery);
  const effectiveDocs = useMemo(() => mergeDocLists(workspaceDocs, folderDocs), [folderDocs, workspaceDocs]);
  // A channel's Docs are only its own, even when it has none or is not found: nothing falls back to every channel's.
  const shownDocs = useMemo(
    () => (home === undefined ? effectiveDocs : effectiveDocs.filter((doc) => doc.home?.target === home)),
    [effectiveDocs, home],
  );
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
  const missingHome = home !== undefined && homeChannel === undefined;
  const showCreateCard = !missingHome && (creating || isEmptyWorkspace);
  const folders = useMemo(() => knownDocFolders(effectiveDocs), [effectiveDocs]);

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
    void refreshAfterMutation(queryPrefix("docs", "list"));
  }, [docInboxResponse, effectiveDocs, isLoaded, refreshAfterMutation]);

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
        docs: shownDocs,
        inboxByRef,
        draftRefs,
        filter,
        keptHome: homeChannel ?? (homeId === undefined ? undefined : homesSeen.get(homeId)),
      }),
    [draftRefs, shownDocs, filter, homeChannel, homeId, homesSeen, inboxByRef],
  );

  // Both inboxes can still contain the Doc just read. Pick the next unread row after their refresh.
  const unreadReady = docInboxResponse !== undefined && !docInbox.isFetching && !inbox.isFetching;
  const { scroller, openDoc } = useDocReturn(
    visit, filter, arranged.visibleRefs, rowRefs,
    isLoaded && !folderPending && (!filter.unreadOnly || unreadReady),
  );

  const registerRow = useCallback((ref: string, element: HTMLAnchorElement | null) => {
    if (element === null) rowRefs.current.delete(ref);
    else rowRefs.current.set(ref, element);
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
      await refreshAfterMutation(queryPrefix("inbox"));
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
    if (missingHome) return;
    const shown = homeChannel ?? homeOfFilter(filter.home, homesSeen) ?? null;
    setNewDocHome(shown === null ? null : shown.target);
    setNewDocExtraHome(shown !== null && !channels.some((channel) => channel.target === shown.target) ? shown : undefined);
    setNewDocFolder(typeof folder === "string" ? folder : "");
    setError(undefined);
    pendingFocusTitleInputRef.current = true;
    setCreating(true);
  };

  // New Doc from the command palette (T-425): the form, or its title field when the form is already out.
  usePageIntent("new-doc", () => (showCreateCard ? titleInputRef.current?.focus() : openCreateCard()));

  const onCreate = (event: FormEvent): void => {
    event.preventDefault();
    if (missingHome || title.trim() === "" || busy) return;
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
        void refreshAfterMutation(queryPrefix("docs"));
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

  const statusTabs: readonly DocStatusTab[] = [
    { value: "active", label: "Active", count: arranged.counts.active },
    { value: "working", label: "Working", count: arranged.counts.working },
    { value: "settled", label: "Settled", count: arranged.counts.settled },
    // Ask for older archives only when the reader opens this tab.
    ...(arranged.counts.totalArchived > 0 || filter.status === "archived" || folderQuery !== undefined
      ? [{ value: "archived" as const, label: "Archived", count: arranged.counts.archived }]
      : []),
  ];

  const effectiveHomeFilter =
    channelHome !== undefined || filter.home === "all" || arranged.homeOptions.some((option) => option.value === filter.home) ? filter.home : "all";

  const folderTree = useMemo(
    () => buildDocFolderTree(shownDocs, { home: effectiveHomeFilter, status }),
    [shownDocs, effectiveHomeFilter, status],
  );
  const hasFolders = folders.length > 0 || folder !== undefined;
  const showTree = isLoaded && !isEmptyWorkspace && hasFolders && !foldersHidden;
  const hideFolders = (hidden: boolean): void => {
    writeFoldersHidden(hidden);
    setFoldersHidden(hidden);
  };
  const folderPickerValue = folder === undefined ? "all" : folder === null ? "unfiled" : `folder:${folder}`;
  /** How many of the folded pickers are away from their default: the phone's Filter button counts them. */
  const pickedFilters =
    (channelHome !== undefined || effectiveHomeFilter === "all" ? 0 : 1) + (folder === undefined ? 0 : 1) + (filter.sort === DEFAULT_DOC_INDEX_FILTER.sort ? 0 : 1);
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

  const rowColumns = useMemo(
    () =>
      docRowColumns(
        [...arranged.pinnedRows, ...arranged.mainRows].map((row) => row.doc),
        { shownFolder: folder, oneHome: home !== undefined || effectiveHomeFilter !== "all" },
      ),
    [arranged.mainRows, arranged.pinnedRows, effectiveHomeFilter, folder, home],
  );

  const searchWords = useMemo(() => filter.query.trim().split(/\s+/).filter((word) => word !== ""), [filter.query]);

  const emptyNotice = useMemo(
    () => describeEmptyDocsFilter({ filter, counts: arranged.counts, serverHasUnreadDocs }),
    [arranged.counts, filter, serverHasUnreadDocs],
  );
  const showUnreadPill =
    arranged.counts.unreadInStatus > 0 ||
    filter.unreadOnly ||
    (filter.home === "all" && filter.query.trim() === "" && serverHasUnreadDocs);
  const waitingForDocInbox = filter.unreadOnly && docInboxResponse === undefined;
  const showShelf = !showUnreadPill && folderError === null && arranged.pinnedRows.length === 0 && arranged.mainRows.length > 0;

  const unreadPill = (
    <DocsUnreadPill
      on={filter.unreadOnly}
      count={arranged.counts.unreadInStatus}
      onToggle={() => setFilter((current) => ({ ...current, unreadOnly: !current.unreadOnly }))}
    />
  );

  return (
    <>
      <div className={home === undefined ? "contents" : "channel-top shrink-0"}>
      <header className={home === undefined ? HEADER : CHANNEL_STRIP}>
        <BackLink {...TO_CHANNELS} />
        {home === undefined ? <h1 className={PAGE_TITLE}>Docs</h1> : <ChannelViewHeading channel={home} current="docs" info={homeChannel} allHref={hashForDocs({ folder, status })} />}
        {summary !== "" && <span className={`text-xs text-ink-500 tabular-nums dark:text-ink-400 ${home === undefined ? "" : "sm:hidden"}`}>{summary}</span>}
        <div className="ml-auto flex items-center gap-1.5">
          {hasUnreadDocs && (
            <button
              type="button"
              className={QUIET_BUTTON}
              disabled={markingAllRead}
              title="Mark all read"
              onClick={() => void markAllDocsRead()}
            >
              <Icon name="check" className="strip-icon size-4 sm:hidden" />
              <span className="strip-words max-sm:sr-only">{markingAllRead ? "Marking…" : "Mark all read"}</span>
            </button>
          )}
          {!isEmptyWorkspace && (
            <button
              ref={newDocButtonRef}
              disabled={missingHome}
              type="button"
              aria-expanded={showCreateCard}
              className={showCreateCard ? PRESSED_BUTTON : PRIMARY_BUTTON}
              onClick={() => showCreateCard ? closeCreateCard() : openCreateCard()}
            >
              <Icon name="plus" className="size-3.5" />
              <span>New Doc</span>
            </button>
          )}
        </div>
        {home === undefined && <CalmSky />}
      </header>
      {home !== undefined && <><ChannelViewPhoneLine channel={home} current="docs" allHref={hashForDocs({ folder, status })} /><CalmSky /></>}
      </div>

      <div ref={scroller} className="min-h-0 flex-1 overflow-y-auto">
        <div className="flex w-full gap-6 px-3 py-3 sm:px-5 sm:py-4">
          {showTree && (
            <aside className="sticky top-0 hidden max-h-[calc(100dvh-7rem)] w-56 shrink-0 self-start overflow-y-auto min-[72rem]:block">
              <DocFolderTreeNav tree={folderTree} selection={folder} status={status} home={home} onHide={() => hideFolders(true)} />
            </aside>
          )}
          <div className="min-w-0 flex-1 space-y-3.5">
          {showCreateCard && (
            <form
              onSubmit={onCreate}
              aria-label="Create a new Doc"
              className={`${PANEL} p-4`}
            >
              <div className="flex flex-wrap items-center gap-2">
                <input
                  ref={titleInputRef}
                  aria-label="Title of a new Doc"
                  placeholder="New Doc title"
                  className={`${FIELD} flex-1 basis-52`}
                  maxLength={MAX_DOC_TITLE_LENGTH}
                  value={title}
                  onChange={(event) => {
                    setNewDocHome(newDocHome);
                    setTitle(event.target.value);
                  }}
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

          {missingHome ? (
            <p className="p-2 text-sm text-ink-500">{channelQuery.isPending ? "Loading…" : `Channel ${home} is unavailable.`}</p>
          ) : !isLoaded ? (
            <p className="p-2 text-sm text-ink-500">
              {docsQuery.error === null ? "Loading…" : messageOf(docsQuery.error)}
            </p>
          ) : isEmptyWorkspace ? (
            <p className="px-2 py-8 text-center text-sm text-ink-400">
              No Docs yet. Give the first one a title above to start writing together.
            </p>
          ) : (
            <>
              <div className="@container/filters space-y-2.5">
                {folder !== undefined && <DocFolderBreadcrumb folder={folder} status={status} home={home} current />}
                {/* Keep search and Unread together until all three pickers fit beside the field. */}
                <div className="flex flex-wrap items-center gap-2">
                  <div className="flex min-w-0 basis-full items-center gap-2 @min-[44rem]/filters:contents">
                    <div className="relative flex min-w-0 flex-1 basis-56 items-center">
                      <span className="pointer-events-none absolute left-2.5 flex items-center">
                        <Icon name="search" className="size-4 text-ink-400 dark:text-ink-500" />
                      </span>
                      <input
                        type="search"
                        aria-label="Search Docs"
                        placeholder="Search Docs…"
                        title="Search by title, D-number, #channel or @author."
                        onCompositionStart={composition.onCompositionStart}
                        onCompositionEnd={composition.onCompositionEnd}
                        onKeyUp={composition.onKeyUp}
                        onBlur={composition.onBlur}
                        value={filter.query}
                        onChange={(event) => setFilter((current) => ({ ...current, query: event.target.value }))}
                        onKeyDown={(event) => {
                          if (event.key === "Escape" && filter.query !== "" && !composition.isComposingKey(event.nativeEvent)) {
                            event.preventDefault();
                            event.stopPropagation();
                            setFilter((current) => ({ ...current, query: "" }));
                          }
                        }}
                        className={`${FIELD} w-full pl-8 [&::-webkit-search-cancel-button]:hidden ${filter.query !== "" ? "pr-8" : ""}`}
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
                    {showUnreadPill && <div className="flex shrink-0 @min-[44rem]/filters:hidden">{unreadPill}</div>}
                    {/* On a phone the pickers fold behind this button and open on the line below it. */}
                    <button
                      type="button"
                      title="Filter by channel or folder, or sort"
                      aria-expanded={phoneFiltersOpen}
                      aria-controls="docs-pickers"
                      onClick={() => setPhoneFiltersOpen((open) => !open)}
                      className={`${phoneFiltersOpen || pickedFilters > 0 ? PRESSED_BUTTON : OUTLINE_BUTTON} relative h-6 shrink-0 px-1.5 py-0 after:absolute after:inset-x-0 after:-inset-y-[11px] sm:hidden`}
                    >
                      <Icon name="manage" className="size-3.5" />
                      <span className="sr-only">Filter</span>
                      {pickedFilters > 0 && <span className="font-mono text-[11px] tabular-nums">{pickedFilters}</span>}
                    </button>
                  </div>
                  <div
                    id="docs-pickers"
                    className={`flex min-w-0 basis-full items-center gap-2 @min-[44rem]/filters:contents @max-[44rem]/filters:*:flex-1 ${phoneFiltersOpen ? "" : "max-sm:hidden"}`}
                  >
                    {home === undefined && arranged.homeOptions.length > 0 && (
                      <Select
                        label="Filter Docs by Home channel"
                        compactLabel={effectiveHomeFilter === "all" ? "Channels" : undefined}
                        value={effectiveHomeFilter}
                        options={arranged.homeOptions}
                        onChange={(choice) => setFilter((current) => ({ ...current, home: choice }))}
                        className={`${FILTER_SELECT} sm:min-w-36`}
                      />
                    )}
                    {hasFolders && (
                      <Select
                        label="Filter Docs by folder"
                        compactLabel={folderPickerValue === "all" ? "Folders" : undefined}
                        value={folderPickerValue}
                        options={folderPickerOptions}
                        onChange={(value) =>
                          goTo(
                            { folder: value === "all" ? undefined : value === "unfiled" ? null : value.slice("folder:".length) },
                            "push",
                          )
                        }
                        className={`${FILTER_SELECT} sm:min-w-36 ${foldersHidden ? "" : "min-[72rem]:hidden"}`}
                      />
                    )}
                    {hasFolders && foldersHidden && (
                      <button type="button" className={`${QUIET_BUTTON} max-[72rem]:hidden`} onClick={() => hideFolders(false)}>
                        <Icon name="folder" className="size-3.5" />
                        <span>Show folders</span>
                      </button>
                    )}
                    <Select
                      label="Sort Docs"
                      compactLabel={filter.sort === "updated" ? "Updated" : undefined}
                      value={filter.sort}
                      options={SORT_OPTIONS}
                      onChange={(sort) => setFilter((current) => ({ ...current, sort }))}
                      className={`${FILTER_SELECT} sm:min-w-40`}
                    />
                  </div>
                </div>

                {searchWords.length > 0 && (folderDocs ?? workspaceDocs).length >= DOCS_LISTED_CAP && (
                  <p className="text-sm text-ink-500">
                    Search covers the newest {DOCS_LISTED_CAP} Docs {folderDocs === undefined ? "in the workspace" : "in this selection"} and any older pinned or unread Docs loaded here.
                  </p>
                )}
                <div className="flex flex-wrap items-center justify-between gap-1.5">
                  <DocStatusTabs tabs={statusTabs} current={filter.status} onChoose={setStatus} />

                  {showUnreadPill && <div className="flex @max-[44rem]/filters:hidden">{unreadPill}</div>}
                  {showShelf && <span aria-hidden="true" className="pixel-shelf hidden" />}
                </div>
              </div>

              {folderError !== null && (
                <p role="alert" className={ALERT}>
                  Older Docs could not be loaded: {messageOf(folderError)}
                </p>
              )}
              {waitingForDocInbox || (folderPending && arranged.totalVisible === 0) ? (
                <p className="p-2 text-sm text-ink-500">
                  {waitingForDocInbox && docInbox.error !== null ? messageOf(docInbox.error) : "Loading…"}
                </p>
              ) : arranged.totalVisible === 0 ? (
                <div className={EMPTY_LIST}>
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
                          navigateHash(hashForDocs({ home }), "replace");
                        }
                      }}
                    >
                      {emptyNotice.actionLabel}
                    </button>
                  </div>
                </div>
              ) : (
                <div className="@container/docs space-y-4">
                  {arranged.pinnedRows.length > 0 && (
                    <section aria-label="Pinned Docs">
                      <h2 className={`flex items-center gap-1.5 px-1 pb-1.5 ${GROUP_LABEL} select-none`}>
                        <PinIcon pinned className="size-3 text-ink-950 dark:text-ink-50" />
                        <span>Pinned</span>
                      </h2>
                      <ul className={GROUP_ROWS}>
                        {arranged.pinnedRows.map((row) => (
                          <DocIndexRow key={row.doc.id} row={row} shownFolder={folder} columns={rowColumns} searchWords={searchWords} onRegisterRow={registerRow} onOpen={openDoc} />
                        ))}
                      </ul>
                    </section>
                  )}

                  {arranged.mainRows.length > 0 && (
                    <section aria-label="Docs list">
                      {arranged.pinnedRows.length > 0 && (
                        <h2 className={`px-1 pb-1.5 ${GROUP_LABEL} select-none`}>
                          {filter.status === "active"
                            ? "All active"
                            : filter.status === "working"
                              ? "Working"
                              : filter.status === "settled"
                                ? "Settled"
                                : "Archived"}
                        </h2>
                      )}
                      <ul className={GROUP_ROWS}>
                        {arranged.mainRows.map((row) => (
                          <DocIndexRow key={row.doc.id} row={row} shownFolder={folder} columns={rowColumns} searchWords={searchWords} onRegisterRow={registerRow} onOpen={openDoc} />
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
