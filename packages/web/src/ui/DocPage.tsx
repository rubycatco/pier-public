import { skipToken, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

import {
  type DocCommentDto,
  type DocCommentsResponse,
  type MessageDto,
} from "@pier/shared/protocol";
import {
  ALERT,
  BackLink,
  Icon,
  ICON_BUTTON,
  ICON_LABEL_BUTTON,
  INLINE_QUIET_BUTTON,
  NOTICE_BAR,
  OUTLINE_BUTTON,
  PAGE_NOTICE,
  PinIcon,
  PRESSED_BUTTON,
  PRIMARY_BUTTON,
  QUIET_BUTTON,
  UnreadBadge,
} from "@pier/design/bits";
import { MoreMenu, reportFailure, toasts, type MenuAction } from "@pier/design/kit";

import { ApiError } from "../api/client.ts";
import { discussionOf, openDiscussion } from "../docs/discussion.ts";
import type { DocEditDraft } from "../docs/docEditDrafts.ts";
import { docNews, editorsOf, seenAfterComparison } from "../docs/docNews.ts";
import {
  anchorIn,
  applyDocReadToComments,
  checkQuote,
  describeDocCommentsToggle,
  docCommentsPaneStore,
  draftsOf,
  formatDocPrintColophon,
  hasPendingDocComments,
  headingUnlikeName,
  shouldShowMastheadTitle,
  threadsOf,
  type DocCommentsBadgeTone,
  type QuoteCheck,
} from "../docs/docPage.ts";
import { hasUnsavedDocDraft } from "../docs/lateSaves.ts";
import {
  createDocReadingScope,
  extractDocOutline,
  findHeadingForSectionParam,
  type DocHeading,
  type OpenAnchoredComment,
} from "../docs/toc.ts";
import { clearPassage, pendingPassage, quotedBlock, subscribePassage } from "../docs/passageLink.ts";
import { headingPath } from "../docs/docSection.ts";
import { landDocSection, sectionLandingNote } from "../docs/sectionLanding.ts";
import { selectedQuote } from "../docs/docSelection.ts";
import { useActiveHeading } from "./useActiveHeading.ts";
import { useCommentPassageMarks } from "./useCommentPassageMarks.ts";
import { useWhoChanged } from "./useWhoChanged.ts";
import { StillText } from "./stillText.ts";
import { backLabelFor, currentPushedFrom, goBackFromPage, stateAbove } from "../backTo.ts";
import { originList } from "../docs/visits.ts";
import { Markdown, preloadRichBlocks, type DocReadingOptions } from "../messages/Markdown.tsx";
import { detailHash, paneRoute } from "../paneRoute.ts";
import { InsidePane, usePaneCovered } from "./PaneContext.ts";
import { ACTIVITY_HASH, DOCS_HASH, INBOX_HASH, hashForDoc, hashForTarget, isPlainLeftClick, navigateHash } from "../routes.ts";
import { patchQueryData, queryPrefix } from "../sync/queryRefresh.ts";
import { PageHeader, PageSkyAhead } from "./PageSky.tsx";
import { docBlocks, type EditPoint, type Span } from "@pier/editor/docBlocks";
import { parseDoc } from "@pier/editor/passages";
import { firstVisibleBlock } from "../docs/docPassage.ts";
import { Editing, prepareDocEditor } from "./DocEditing.tsx";
import type { EditorHands } from "./DocEditor.tsx";
import { EmptyDoc, LiveBar } from "./DocLiveEditing.tsx";
import { DocSaveState } from "./DocSaverBar.tsx";
import { docPresses, useDocPress } from "./docPresses.ts";
import { useDocSaver, useGuideOf } from "./useDocSaver.ts";
import { docComponents, DocMarksContext, DocTicksContext, type DocMarks } from "./DocMarkdown.tsx";
import { revealFold } from "./DocFolds.tsx";
import { DocChanges, type ShownChanges } from "./DocChanges.tsx";
import { DOC_COMMENTS_ID, DocComments } from "./DocComments.tsx";
import { DocForMeFoot, useCommentsForMe } from "./DocForMe.tsx";
import { landAtComment } from "./commentLanding.ts";
import { DocSelectionComments } from "./DocSelectionComments.tsx";
import { useDocNewTask } from "./DocNewTask.tsx";
import { useDocCommentDraft } from "./useDocCommentDraft.ts";
import { MoveDocDialog } from "./DocFolder.tsx";
import { DocMasthead } from "./DocMasthead.tsx";
import { DocNewsLine } from "./DocNews.tsx";
import { DocOnlyBar, useDocOnly } from "./DocOnly.tsx";
import { RenameDocDialog } from "./DocRename.tsx";
import { DocUnderPlaces, useDocUnder } from "./DocUnder.tsx";
import { DocSideToc, DocTopToc } from "./DocToc.tsx";
import { useEscapeLayer } from "./KeyboardShortcuts.tsx";
import { OutcomeProgress } from "./OutcomeProgress.tsx";
import { scrollItself, showItself } from "./pageScroll.ts";
import { ReferencedIn } from "./References.tsx";
import {
  messageOf,
  useActors,
  useDocComments,
  useDocInbox,
  useDocPins,
  useDocSideCommentsLayout,
  useDesktopSidebarLayout,
  usePageVisible,
  useRuns,
  useSession,
} from "./session.ts";
import { useDocMessages } from "./useDocMessages.ts";
import { useDocWriting } from "./useDocWriting.ts";
import { useDocHere, useNewDoc } from "./useNewDoc.ts";
import { useSameValue } from "./sameValue.ts";
import { RefStub } from "./RefStub.tsx";

// A Doc's Task views and html blocks draw with it, not a moment after.
preloadRichBlocks();

const NO_COMMENTS: readonly DocCommentDto[] = [];
const NO_MESSAGES: readonly MessageDto[] = [];

const COMMENTS_BADGE_CLASS: Readonly<Record<DocCommentsBadgeTone, string>> = {
  signal: "bg-signal-600 text-white dark:bg-signal-500 dark:text-ink-950",
  amber: "bg-amber-500 text-amber-950",
  neutral: "bg-ink-200/90 text-ink-700 dark:bg-ink-700 dark:text-ink-100",
};

const subscribeDocCommentsCollapsed = (listener: () => void): (() => void) => docCommentsPaneStore.subscribe(listener);
const getDocCommentsCollapsed = (): boolean => docCommentsPaneStore.isCollapsed();

interface ActiveHighlight {
  readonly row?: Span | undefined;
  readonly blockId?: string | undefined;
  readonly headingSlug?: string | undefined;
  readonly commentNumber?: number | undefined;
}

interface ActiveEditingSession {
  /** It saves itself (`useDocSaver.ts`), which then knows the version and the draft; else by the buttons under it. */
  readonly itself: boolean;
  readonly point: EditPoint;
  /** The version the text lies on: a newer one once others' changes were laid in. */
  readonly base: number;
  readonly initial: string;
  /** The published `content` of `base` when known; `undefined` when resuming a draft from an older Doc version. */
  readonly baseline: string | undefined;
  /** Stored draft snapshot resumed into this editor mount, if any. */
  readonly restoredDraft: DocEditDraft | undefined;
}

function readDoc(content: string) {
  const root = parseDoc(content);
  return { outline: extractDocOutline(content, root), sourceBlocks: docBlocks(content, root) };
}

/** A Doc: its text or the editor, its Table of Contents, and its comments beside it. Mount it with `docMount` as its key. */
export function DocPage({
  docRef: named,
  comment: requestedComment,
  section,
  heading: sectionHeading,
  only = false,
}: {
  /** None for a Doc that is not made yet: the page is the same, and stays once it is. */
  readonly docRef?: string;
  readonly comment?: number | undefined;
  readonly section?: string | undefined;
  /** The heading the link named with `section` (`D-46 §7「4. 提议」`): it wins over the number (T-556). */
  readonly heading?: string | undefined;
  /** Show that section alone (`DocOnly.tsx`). */
  readonly only?: boolean | undefined;
}) {
  const { api, docDrafts, docCommentDrafts, me, refreshAfterMutation } = useSession();
  const fresh = useNewDoc(named === undefined);
  const docRef = named ?? fresh?.ref() ?? "";
  const unmade = docRef === "";
  const { isDocPinned, togglePin } = useDocPins();
  const actors = useActors().data?.actors;
  const actorsByHandle = useMemo(
    () => new Map((actors ?? []).map((actor) => [actor.handle, actor])),
    [actors],
  );
  const queries = useQueryClient();
  const [editing, setEditing] = useState<ActiveEditingSession | undefined>();
  // The editor already owns its draft. Subscribing to its own writes would
  // make React rebuild the page for every keystroke.
  const draftRevision = useSyncExternalStore(docDrafts.subscribe, editing ? () => 0 : docDrafts.getRevision);
  const [preview, setPreview] = useState<string>();
  const [dirty, setDirty] = useState(false);
  const hands = useRef<EditorHands | undefined>(undefined);
  const pressed = useDocPress();
  const move = useRef<((point: EditPoint) => void) | undefined>(undefined);
  /** The earlier version the Changes view compares with; none while the text shows. */
  const [changesFrom, setChangesFrom] = useState<number>();
  /** The Doc as of the changes drawn last: what the reader has seen while they show. */
  const [changesShown, setChangesShown] = useState<ShownChanges>();
  const inside = useContext(InsidePane);
  const covered = usePaneCovered();
  const pageVisible = usePageVisible() && !covered;
  const changeSection = useCallback((href: string, mode: "push" | "replace" = "replace") => {
    const hash = inside ? detailHash(paneRoute(location.hash).base, href) : href;
    const state = history.state;
    // Only a section shown alone is a place of its own to come back from.
    if (mode === "push") return navigateHash(hash, "push", { ...stateAbove(state, hash), docOnly: docRef });
    navigateHash(hash, "replace", state?.pierPane === location.hash ? { ...state, pierPane: hash } : state);
  }, [inside, docRef]);
  const fromActivity = history.state?.activityComments === docRef;
  const listedFrom = inside ? undefined : currentPushedFrom();
  const backTo = fromActivity ? (history.state.fromActivity === INBOX_HASH ? INBOX_HASH : ACTIVITY_HASH) : listedFrom ?? originList(api, fresh ? "" : docRef);
  const savedCollapsed = useSyncExternalStore(subscribeDocCommentsCollapsed, getDocCommentsCollapsed);
  const phone = !useDesktopSidebarLayout();
  const [moving, setMoving] = useState(false);
  /** What opened the rename dialog. */
  const [renaming, setRenaming] = useState<HTMLElement | null>(null);
  const sideBySide = useDocSideCommentsLayout() && !inside;
  // Take the default once per visit. Resolving the last thread or receiving a new one must not reflow the page.
  const [wideOpen, setWideOpen] = useState<boolean>();
  const [splitCollapsed, setSplitCollapsed] = useState(true);
  const [showForVisit, setShowForVisit] = useState(fromActivity || requestedComment !== undefined);
  const commentsCollapsed = !showForVisit && (sideBySide ? savedCollapsed || !wideOpen : splitCollapsed);
  const commentsVisible = !commentsCollapsed;
  const articleRef = useRef<HTMLElement>(null);
  const readingPosition = useRef<{ id: string; offset: number } | undefined>(undefined);

  // A narrower column can move a passage by several screens. Keep the first visible block in place.
  const rememberPassage = useCallback(() => {
    const article = articleRef.current;
    if (article === null || article.scrollTop === 0) return;
    const top = article.getBoundingClientRect().top;
    for (const block of article.querySelectorAll<HTMLElement>("[data-doc-block]")) {
      const rect = block.getBoundingClientRect();
      if (rect.bottom <= top || block.dataset.docBlock === undefined) continue;
      readingPosition.current = { id: block.dataset.docBlock, offset: rect.top - top };
      break;
    }
  }, []);

  const setCommentsCollapsed = useCallback((value: boolean) => {
    setShowForVisit(false);
    if (sideBySide) {
      rememberPassage();
      if (!value) setWideOpen(true);
      docCommentsPaneStore.setCollapsed(value);
    } else {
      setSplitCollapsed(value);
    }
  }, [sideBySide, rememberPassage]);

  useLayoutEffect(() => {
    const position = readingPosition.current;
    const article = articleRef.current;
    readingPosition.current = undefined;
    if (position === undefined || article === null) return;
    const block = article.querySelector<HTMLElement>(`[data-doc-block="${position.id}"]`);
    if (block !== null) {
      scrollItself(article, article.scrollTop + block.getBoundingClientRect().top - article.getBoundingClientRect().top - position.offset);
    }
  }, [commentsCollapsed]);

  const doc = useDocHere(docRef, fresh);
  const docInbox = useDocInbox();
  // The PUT returns a version, but only the next GET contains the merged text.
  // Keep this lower bound in the session cache even if the writer leaves during the PUT.
  const savedKey = ["savedDocVersion", docRef];
  const savedVersion = useQuery<number>({ queryKey: savedKey, queryFn: skipToken, initialData: 0 });
  const saving = useDocSaver(docRef, doc.data, fresh);
  const guides = useGuideOf(docRef);
  // Until that is known, it is saved by hand too.
  const byHand = guides?.length !== 0;
  const live = editing?.itself === false ? undefined : saving.view;
  const version = doc.data?.doc.version ?? 0;
  /** The words shown are the ones being saved, or were and the page has not read them yet. */
  const ahead = live !== undefined && (live.unsaved || live.base > version);
  const awaitingText = !ahead && editing?.itself !== true && (savedVersion.data ?? 0) > version;
  const unsaved = live?.unsaved ?? dirty;
  const onVersion = live?.base ?? editing?.base ?? version;
  const reading = !awaitingText && !unsaved && onVersion === version;
  const commentsShownOnScreen = pageVisible && !awaitingText && doc.data !== undefined && commentsVisible;
  const shownDoc = useMemo(() => {
    if (!pageVisible || unmade || doc.data === undefined) return undefined;
    // While Changes show, a new version counts as seen once its changes are drawn, not while they load or fail.
    if (reading) return changesFrom === undefined ? doc.data.doc : changesShown?.doc;
    // Comments opened beside unsaved words are read too, with the version those words lie on (T-1970).
    return editing !== undefined && commentsShownOnScreen ? { ...doc.data.doc, version: onVersion } : undefined;
  }, [pageVisible, unmade, doc.data, reading, changesFrom, changesShown, editing, onVersion, commentsShownOnScreen]);
  const comments = useDocComments(docRef);
  /** The version whose changes the reader has seen: the one the Doc opened with, then what they compared or dismissed. */
  const [seenVersion, setSeenVersion] = useState<number>();
  const waitingForAutoOpen = sideBySide && !savedCollapsed && !showForVisit && wideOpen === undefined && !comments.isError;
  const shownPublishedCommentSeq = useMemo(() => {
    if (!commentsShownOnScreen || comments.isError || comments.data === undefined) return null;
    return typeof comments.data.comment_seq === "number" ? comments.data.comment_seq : 0;
  }, [commentsShownOnScreen, comments.isError, comments.data]);

  const lastConfirmedReadRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (shownDoc === undefined || waitingForAutoOpen) return;
    if (commentsShownOnScreen && !comments.isError && (comments.data === undefined || comments.isFetching)) return;
    const key = `${shownDoc.ref}:${shownDoc.version}:${shownDoc.status}:${shownPublishedCommentSeq ?? "collapsed"}`;
    if (lastConfirmedReadRef.current === key) return;
    lastConfirmedReadRef.current = key;
    let cancelled = false;
    void api
      .markDocRead(shownDoc.ref, { version: shownDoc.version, status: shownDoc.status, comment_seq: shownPublishedCommentSeq })
      .then(
        (response) => {
          patchQueryData<DocCommentsResponse>(queries, ["docs", "comments", docRef], (current) =>
            applyDocReadToComments(current, shownPublishedCommentSeq, response.last_read_seq),
          );
          if (!cancelled && response.advanced !== false) void refreshAfterMutation(queryPrefix("inbox"));
        },
        () => {
          if (lastConfirmedReadRef.current === key) lastConfirmedReadRef.current = undefined;
        },
      );
    return () => {
      cancelled = true;
    };
  }, [api, comments.data, comments.isError, comments.isFetching, commentsShownOnScreen, docRef, queries, refreshAfterMutation, shownDoc, shownPublishedCommentSeq, waitingForAutoOpen]);

  const [selection, setSelection] = useState<QuoteCheck>();
  const [activeSlug, setActiveSlug] = useState<string | undefined>(undefined);
  const [topTocOpen, setTopTocOpen] = useState(false);
  const [copiedSlug, setCopiedSlug] = useState<string | undefined>(undefined);
  const [highlight, setHighlight] = useState<ActiveHighlight | undefined>(undefined);
  /** The comment a reader opened from its mark in the text: its card and passage stay marked until another is picked. */
  const [activeComment, setActiveComment] = useState<number | undefined>(undefined);

  const commentsButtonRef = useRef<HTMLButtonElement>(null);
  const moreButtonRef = useRef<HTMLButtonElement>(null);
  const commentBoxRef = useRef<HTMLTextAreaElement>(null);
  const pendingFocusCommentsRef = useRef(false);
  const pendingFocusNewCommentRef = useRef(false);
  // A notification or discussion link opens the thread even if it has since been resolved.
  const landingState: unknown = requestedComment ?? (fromActivity ? history.state?.comment : undefined);
  const landingComment = typeof landingState === "number" && Number.isSafeInteger(landingState) ? landingState : undefined;
  const forMe = useCommentsForMe(comments.data, landingComment);
  const pendingCommentScrollRef = useRef<number | undefined>(undefined);
  useLayoutEffect(() => {
    if (landingComment === undefined) return;
    pendingCommentScrollRef.current = landingComment;
    setShowForVisit(true);
  }, [landingComment]);
  const readerRef = useRef<HTMLDivElement>(null);
  const scrollWrapRef = useRef<HTMLDivElement>(null);
  const proseRef = useRef<HTMLDivElement>(null);
  const appliedRouteSectionRef = useRef<string | undefined>(undefined);
  const pinnedSlugRef = useRef<string | undefined>(undefined);
  const programmaticScrollUntilRef = useRef(0);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const closeTopToc = useCallback(() => setTopTocOpen(false), []);

  const toggleCommentsPane = useCallback(() => {
    setTopTocOpen(false);
    setCommentsCollapsed(!commentsCollapsed);
  }, [commentsCollapsed, setCommentsCollapsed]);

  const collapseCommentsFromPane = useCallback(() => {
    pendingFocusCommentsRef.current = true;
    setTopTocOpen(false);
    setCommentsCollapsed(true);
  }, [setCommentsCollapsed]);

  useEscapeLayer(!covered && !sideBySide && commentsVisible && !topTocOpen && !moving && renaming === null && editing === undefined, collapseCommentsFromPane, "pane");
  useEscapeLayer(!covered && doc.data !== undefined && topTocOpen && editing === undefined, closeTopToc, "overlay");

  useEffect(
    () => () => {
      clearTimeout(copyTimerRef.current);
      clearTimeout(highlightTimerRef.current);
    },
    [],
  );

  useLayoutEffect(() => {
    if (!commentsCollapsed || !pendingFocusCommentsRef.current) return;
    pendingFocusCommentsRef.current = false;
    if (commentsButtonRef.current !== null && commentsButtonRef.current.offsetParent !== null) {
      commentsButtonRef.current.focus({ preventScroll: true });
    }
  }, [commentsCollapsed]);

  useLayoutEffect(() => {
    if (!pendingFocusNewCommentRef.current || commentsCollapsed) return;
    const box = commentBoxRef.current;
    if (box === null) return;
    pendingFocusNewCommentRef.current = false;
    showItself(box);
    box.focus({ preventScroll: true });
  }, [commentsCollapsed]);

  useLayoutEffect(() => {
    const targetNumber = pendingCommentScrollRef.current;
    if (targetNumber === undefined || commentsCollapsed || comments.data === undefined) return;
    const card = readerRef.current?.querySelector<HTMLElement>(`#doc-comment-${targetNumber}`) ?? null;
    if (card === null) return;
    pendingCommentScrollRef.current = undefined;
    setActiveComment(targetNumber);
    landAtComment(card);
  }, [commentsCollapsed, comments.data, doc.data, landingComment]);

  const content = preview ?? editing?.initial ?? (ahead ? live.text : undefined) ?? doc.data?.content ?? "";
  const all = comments.data?.comments ?? NO_COMMENTS;
  const savedText = doc.data?.content ?? "";
  const savedDoc = useMemo(() => readDoc(savedText), [savedText]);
  const { outline, sourceBlocks } = useMemo(() => (content === savedText ? savedDoc : readDoc(content)), [content, savedText, savedDoc]);
  const landing = useMemo(() => landDocSection(outline.headings, content, section, sectionHeading), [outline.headings, content, section, sectionHeading]);
  const [landingNoteHidden, setLandingNoteHidden] = useState<string | undefined>(undefined);
  const landingNote = doc.data === undefined ? undefined : sectionLandingNote(landing);
  const onlyHeading = only && landing !== undefined && landing.kind !== "lost" ? landing.heading : undefined;
  // The comments are read anew when their pane opens or closes, and most often mark the same passages as before.
  const openAnchoredComments = useSameValue(useMemo<readonly OpenAnchoredComment[]>(
    () =>
      all.flatMap((comment) => {
        const place = comment.reply_to === null && comment.resolved === null && comment.anchor !== null ? anchorIn(content, comment.anchor) : undefined;
        return place === undefined ? [] : [{ number: comment.number, ...place }];
      }),
    [all, content],
  ));
  const readingScope = useMemo(
    () => createDocReadingScope(outline, openAnchoredComments, sourceBlocks),
    [outline, openAnchoredComments, sourceBlocks],
  );

  const under = useDocUnder(content, readingScope, articleRef);
  // Chrome would hold the text in place before `StillText` or the editor can. What it scrolls passes for the reader's own
  // scrolling (`pageScroll.ts`), and a request it brought under the pointer could be answered at once.
  const holdsPlace = under.open.some(({ item }) => item.kind === "task") ? "[overflow-anchor:none]" : "";
  // Live-sync keeps `useDoc` fresh with `staleTime: Infinity`, so revisiting an unchanged cached Doc will not refetch on mount.
  const confirmed = doc.isFetchedAfterMount || !doc.isStale ? doc.data : undefined;
  useWhoChanged(proseRef, confirmed, content, readingScope, me.handle);

  const opened = confirmed?.doc.version;
  useEffect(() => {
    if (opened !== undefined) setSeenVersion((now) => now ?? opened);
  }, [opened]);
  const threads = useMemo(() => threadsOf(all), [all]);
  const changed = confirmed !== undefined && confirmed.doc.version > (seenVersion ?? Infinity);
  const said = useDocMessages(doc.data?.doc.ref ?? docRef, changed);
  const news = useMemo(
    () => (changed ? docNews(seenVersion ?? Infinity, confirmed.doc, said.isError ? undefined : (said.held?.messages ?? NO_MESSAGES), me.id) : undefined),
    [changed, seenVersion, confirmed, said.isError, said.held?.messages, me.id],
  );
  const runs = useRuns().data?.runs;
  const editors = useMemo(() => editorsOf(runs ?? [], doc.data?.doc.ref ?? docRef), [runs, doc.data?.doc.ref, docRef]);
  const newsShown = editing === undefined && (editors.length > 0 || news !== undefined);
  useEffect(() => {
    if (news !== undefined && changesShown !== undefined) {
      setSeenVersion((now = 0) => seenAfterComparison(now, news, { from: changesShown.from, to: changesShown.doc.version }));
    }
  }, [news, changesShown]);

  // While the text saves itself, what is in it may be asked about at any time: what is not stored yet is not offered.
  const inText = (reading || live !== undefined) && changesFrom === undefined;
  useCommentPassageMarks(articleRef, openAnchoredComments, readingScope, content, activeComment, inText);

  const syncProseSelection = useCallback(() => {
    const prose = proseRef.current;
    if (window.getSelection()?.anchorNode?.parentElement?.closest(".cm-content")) return;
    setSelection(prose === null ? undefined : selectedQuote(prose, window.getSelection(), readingScope, content));
  }, [readingScope, content]);

  useEffect(() => {
    if (!inText || !content) {
      setSelection(undefined);
      return;
    }
    syncProseSelection();
    document.addEventListener("selectionchange", syncProseSelection);
    return () => document.removeEventListener("selectionchange", syncProseSelection);
  }, [content, inText, syncProseSelection]);

  // A jump asked for from the Changes view (a heading, a comment's quote, a change) runs once the text is back.
  const pendingJumpRef = useRef<(() => void) | undefined>(undefined);
  useLayoutEffect(() => {
    const jump = pendingJumpRef.current;
    pendingJumpRef.current = undefined;
    if (changesFrom === undefined) jump?.();
  }, [changesFrom]);
  const showChanges = useCallback((from: number | undefined) => {
    setChangesFrom(from);
    if (from === undefined) setChangesShown(undefined);
  }, []);
  const inTextThen = useCallback((jump: () => void) => {
    if (changesFrom === undefined) return jump();
    pendingJumpRef.current = jump;
    showChanges(undefined);
  }, [changesFrom, showChanges]);

  const flashHighlight = useCallback((next: ActiveHighlight) => {
    setHighlight(next);
    clearTimeout(highlightTimerRef.current);
    highlightTimerRef.current = setTimeout(() => setHighlight(undefined), 2_200);
  }, []);

  /** Scrolls to `element`: at the top, in the middle, or so many pixels below the top of the page's frame. */
  const scrollTargetIntoReadingView = useCallback((element: HTMLElement, mode: "start" | "center" | number) => {
    const wrap = scrollWrapRef.current;
    const article = articleRef.current;
    if (wrap === null || article === null) return;
    const articleOverflow = getComputedStyle(article).overflowY;
    const articleScrolls = articleOverflow === "auto" || articleOverflow === "scroll";
    const scroller = articleScrolls ? article : wrap;
    const scrollerRect = scroller.getBoundingClientRect();
    revealFold(element);
    const shown = element.closest("[data-doc-covered]") ? article.querySelector(".doc-editor") ?? element : element;
    const elementRect = shown.getBoundingClientRect();
    const topTocEl = wrap.querySelector<HTMLElement>(".doc-toc-top");
    const topTocOffset =
      !articleScrolls && topTocEl !== null && getComputedStyle(topTocEl).display !== "none"
        ? topTocEl.getBoundingClientRect().height
        : 0;
    const delta =
      typeof mode === "number" ? elementRect.top - wrap.getBoundingClientRect().top - mode
      : mode === "center"
        ? elementRect.top - scrollerRect.top - Math.max(24, (scrollerRect.height - elementRect.height) / 2)
        : elementRect.top - (scrollerRect.top + topTocOffset) - 16;
    scrollItself(scroller, Math.max(0, scroller.scrollTop + delta));
  }, []);

  const { show: showOnly, leave: showWhole, reveal: revealWhole } = useDocOnly({
    docRef,
    whole: hashForDoc(docRef, section, sectionHeading),
    heading: onlyHeading,
    headings: outline.headings,
    content,
    scope: readingScope,
    shown: doc.data !== undefined && changesFrom === undefined,
    prose: proseRef,
    topOf(heading) {
      const element = proseRef.current?.querySelector(`#${CSS.escape(heading.domId)}`);
      return element ? element.getBoundingClientRect().top - (scrollWrapRef.current?.getBoundingClientRect().top ?? 0) : undefined;
    },
    go: changeSection,
    onBack(slug, top) {
      appliedRouteSectionRef.current = `${doc.data?.doc.ref}:${section ?? ""}:${sectionHeading ?? ""}`;
      const element = proseRef.current?.querySelector<HTMLElement>(`#${CSS.escape(`doc-sec-${slug}`)}`);
      if (element) scrollTargetIntoReadingView(element, top ?? "start");
    },
  });
  useEscapeLayer(!covered && onlyHeading !== undefined && editing === undefined, showWhole, "pane");

  const jumpToHeadingSlug = useCallback(
    (slug: string, options: { readonly updateUrl?: boolean; readonly highlight?: boolean } = {}) => {
      const target = findHeadingForSectionParam(outline.headings, slug);
      if (target === undefined) return;
      const element = articleRef.current?.querySelector<HTMLElement>(`#${CSS.escape(target.domId)}`) ?? null;
      if (element === null) return;
      // Within a section shown alone the address stays: it says what shows.
      const within = onlyHeading !== undefined && !element.hasAttribute("data-doc-outside");
      pinnedSlugRef.current = target.slug;
      programmaticScrollUntilRef.current = Date.now() + 300;
      setActiveSlug(target.slug);
      setTopTocOpen(false);
      if (phone && commentsVisible) setCommentsCollapsed(true);
      scrollTargetIntoReadingView(element, "start");
      if (options.updateUrl === true && !within) {
        const ref = (doc.data?.doc.ref ?? docRef).toUpperCase();
        appliedRouteSectionRef.current = `${ref}:${target.slug}:`;
        changeSection(hashForDoc(ref, target.slug));
      }
      if (options.highlight === true) {
        flashHighlight({ headingSlug: target.slug });
      }
    },
    [changeSection, doc.data?.doc.ref, docRef, flashHighlight, outline.headings, scrollTargetIntoReadingView, phone, commentsVisible, setCommentsCollapsed, onlyHeading],
  );
  /** A choice in the contents: with one section shown, another one takes its place. */
  const selectInToc = (slug: string): void => {
    const heading = outline.headings.find((each) => each.slug === slug);
    if (onlyHeading === undefined || heading === undefined || headingPath(outline.headings, heading).includes(onlyHeading)) {
      return inTextThen(() => jumpToHeadingSlug(slug, { updateUrl: true }));
    }
    setTopTocOpen(false);
    showOnly(heading);
  };

  const incoming = useSyncExternalStore(subscribePassage, pendingPassage);
  // Scroll to `?section=` on initial Doc load, reload, or incoming thread navigation without re-yanking on background refetches.
  useLayoutEffect(() => {
    if (doc.data === undefined || !reading) return;
    const place = `${doc.data.doc.ref}:${section ?? ""}:${sectionHeading ?? ""}`;
    // Shown alone, the section starts at the top, also where it was the one on screen. The whole Doc back is no arrival.
    const alone = `${place}:only`;
    const key = only ? alone : place;
    const passage = incoming?.href === hashForDoc(docRef, section, sectionHeading) ? incoming : undefined;
    const applied = appliedRouteSectionRef.current;
    if (!passage && (applied === key || applied === alone)) return;
    if (section === undefined && !passage) {
      appliedRouteSectionRef.current = key;
      return;
    }
    // A link to a section, followed while Changes show: back to the text first, and this runs again once it is there.
    if (changesFrom !== undefined) return showChanges(undefined);
    const target = landing === undefined || landing.kind === "lost" ? undefined : landing.heading;
    if (passage && pendingPassage() === passage) {
      clearPassage();
      const hit = !landing || landing.kind === "found" ? quotedBlock(content, sourceBlocks, landing?.number, passage.source) : undefined;
      const id = hit && readingScope.findBlockId(hit.from, hit.to);
      const leaf = id && articleRef.current?.querySelector<HTMLElement>(`[data-doc-block="${id}"]`);
      if (leaf && id) {
        appliedRouteSectionRef.current = key;
        scrollTargetIntoReadingView(leaf, "center");
        flashHighlight({ blockId: id, row: hit?.type === "tableRow" ? hit : undefined });
        return;
      }
      toasts.add({ title: "Could not match the quoted passage uniquely." });
    }
    if (target === undefined) {
      appliedRouteSectionRef.current = key;
      return;
    }
    const apply = (): boolean => {
      const element = articleRef.current?.querySelector<HTMLElement>(`#${CSS.escape(target.domId)}`) ?? null;
      if (element === null) return false;
      pinnedSlugRef.current = target.slug;
      programmaticScrollUntilRef.current = Date.now() + 300;
      setActiveSlug(target.slug);
      scrollTargetIntoReadingView(element, "start");
      return true;
    };
    if (apply()) {
      appliedRouteSectionRef.current = key;
      // Re-apply once on the next frame in case container-query layout or font metrics settle after initial mount.
      const raf = requestAnimationFrame(() => {
        apply();
      });
      return () => cancelAnimationFrame(raf);
    }
    return undefined;
  }, [doc.data, reading, scrollTargetIntoReadingView, section, sectionHeading, landing, only, changesFrom, showChanges, incoming, docRef, content, sourceBlocks, readingScope, flashHighlight]);

  // Let section links work before comments arrive. A fresh response can open a review after the jump.
  useLayoutEffect(() => {
    if (wideOpen !== undefined || !comments.isFetchedAfterMount || comments.isFetching) return;
    const open = comments.data !== undefined && (hasPendingDocComments(comments.data) || docCommentDrafts.children(docRef).size > 0);
    if (open && sideBySide && !savedCollapsed && !showForVisit) rememberPassage();
    setWideOpen(open);
  }, [wideOpen, docCommentDrafts, docRef, comments.isFetchedAfterMount, comments.isFetching, comments.data, sideBySide, savedCollapsed, showForVisit, rememberPassage]);

  useActiveHeading({ wrap: scrollWrapRef, article: articleRef, outline, pinned: pinnedSlugRef, quietUntil: programmaticScrollUntilRef, onActive: setActiveSlug }, [commentsCollapsed, doc.data?.doc.id, editing]);

  const onCopySectionLink = useCallback(
    (heading: DocHeading) => {
      const ref = (doc.data?.doc.ref ?? docRef).toUpperCase();
      const hash = hashForDoc(ref, heading.slug, undefined, heading === onlyHeading);
      const fullUrl = `${window.location.origin}${window.location.pathname}${hash}`;
      if (onlyHeading === undefined) {
        appliedRouteSectionRef.current = `${ref}:${heading.slug}:`;
        changeSection(hash);
      }
      const markCopied = (): void => {
        setCopiedSlug(heading.slug);
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = setTimeout(() => {
          setCopiedSlug((current) => (current === heading.slug ? undefined : current));
        }, 2_000);
      };
      if (navigator.clipboard?.writeText !== undefined) {
        void navigator.clipboard.writeText(fullUrl).then(markCopied, (failure: unknown) => {
          reportFailure(`Could not copy link to ${heading.text}`, messageOf(failure));
        });
      } else {
        reportFailure(`Could not copy link to ${heading.text}`, "Clipboard access is not available in this browser.");
      }
    },
    [changeSection, doc.data?.doc.ref, docRef, onlyHeading],
  );

  // Read when a badge is pressed: a new handler would parse the whole text again each time the pane opens or closes.
  const collapsedNow = useRef(commentsCollapsed);
  collapsedNow.current = commentsCollapsed;
  const onSelectCommentBadge = useCallback(
    (commentNumber: number) => {
      flashHighlight({ commentNumber });
      setActiveComment(commentNumber);
      if (collapsedNow.current) {
        pendingCommentScrollRef.current = commentNumber;
        setTopTocOpen(false);
        setCommentsCollapsed(false);
        return;
      }
      const card = readerRef.current?.querySelector<HTMLElement>(`#doc-comment-${commentNumber}`) ?? null;
      if (card === null) return;
      showItself(card);
    },
    [flashHighlight, setCommentsCollapsed],
  );

  const onJumpToQuote = useCallback(
    (start: number, end: number) => {
      const blockId = readingScope.findBlockId(start, end);
      if (blockId === undefined) return;
      const target = articleRef.current?.querySelector<HTMLElement>(`[data-doc-block="${blockId}"]`);
      if (target === null || target === undefined) return;
      if (phone) setCommentsCollapsed(true);
      scrollTargetIntoReadingView(target, "center");
      flashHighlight({ blockId });
      const quoted = openAnchoredComments.find((comment) => comment.start === start && comment.end === end);
      if (quoted !== undefined) setActiveComment(quoted.number);
    },
    [flashHighlight, readingScope, scrollTargetIntoReadingView, phone, setCommentsCollapsed, openAnchoredComments],
  );

  /** Opens the comments pane at its new comment, as `Continue` does for a comment on the whole Doc. */
  const openNewComment = useCallback(() => {
    pendingFocusNewCommentRef.current = true;
    if (commentsCollapsed) {
      setTopTocOpen(false);
      setCommentsCollapsed(false);
    } else if (commentBoxRef.current !== null) {
      showItself(commentBoxRef.current);
      commentBoxRef.current.focus({ preventScroll: true });
      pendingFocusNewCommentRef.current = false;
    }
  }, [commentsCollapsed, setCommentsCollapsed]);

  const revealBlock = useCallback(
    (blockId: string) => {
      const target = articleRef.current?.querySelector<HTMLElement>(`[data-doc-block="${blockId}"]`);
      if (target === null || target === undefined) return;
      scrollTargetIntoReadingView(target, "center");
      flashHighlight({ blockId });
    },
    [flashHighlight, scrollTargetIntoReadingView],
  );

  const docReading = useMemo<DocReadingOptions>(
    () => ({
      scope: readingScope,
      components: docComponents,
      omittedLeadingH1Slug: outline.omittedLeadingH1Slug,
      onCopySectionLink: unmade ? undefined : onCopySectionLink,
      onlySlug: onlyHeading?.slug,
      onShowOnly: showOnly,
      onSelectComment: onSelectCommentBadge,
    }),
    [unmade, onCopySectionLink, onlyHeading?.slug, showOnly, onSelectCommentBadge, outline.omittedLeadingH1Slug, readingScope],
  );
  const docMarks = useMemo<DocMarks>(
    () => ({ copiedSlug, blockId: highlight?.blockId, row: highlight?.row, headingSlug: highlight?.headingSlug }),
    [copiedSlug, highlight?.blockId, highlight?.row, highlight?.headingSlug],
  );

  const refresh = useCallback((): Promise<void> => refreshAfterMutation(queryPrefix("docs")), [refreshAfterMutation]);
  const newComment = useDocCommentDraft(docRef, doc.data?.content ?? "", refresh);
  const newTask = useDocNewTask(doc.data?.doc, doc.data?.content ?? "");
  const { format, writing, onWriting, showToc, showTitle, showViews, otherHeading, formatSelected } = useDocWriting(editing !== undefined, {
    // One begun here is named while it is written.
    name: fresh ? "" : doc.data?.doc.title,
    showToc: outline.showToc && !unmade,
    showTitle: fresh !== undefined || shouldShowMastheadTitle(content, outline),
    showViews: version > 1,
    otherHeading: doc.data && headingUnlikeName(doc.data.doc.title, savedText, savedDoc.outline),
  });
  const { saver } = saving;
  const closeEditor = useCallback(() => {
    saver?.detach();
    setSelection(undefined);
    onWriting(undefined);
    setEditing(undefined);
    setDirty(false);
    setPreview(undefined);
  }, [onWriting, saver]);
  // The writer let go of words another window had taken over.
  useLayoutEffect(() => {
    if (editing?.itself === true && saver === undefined) closeEditor();
  }, [editing, saver, closeEditor]);

  if (doc.data === undefined) {
    return (
      <>
        {!inside && <PageSkyAhead />}
        <div className={PAGE_NOTICE}>
          {doc.error === null ? (
            <p>Loading…</p>
          ) : (
            <p role="alert" className={ALERT}>
              {doc.error instanceof ApiError && doc.error.code === "DOC_NOT_FOUND" ? `There is no Doc ${docRef}, or you cannot see it.` : messageOf(doc.error)}
            </p>
          )}
        </div>
      </>
    );
  }

  const { doc: info, blocks } = doc.data;
  void draftRevision;
  const storedDraft = editing || (live !== undefined && saver?.holds()) ? undefined : docDrafts.get(info.ref);
  const unsavedDraft = hasUnsavedDocDraft(storedDraft, info.version, content) ? storedDraft : undefined;

  const enterEditing = (point = firstVisibleBlock(proseRef.current, readingScope), saidToReopen = false): void => {
    if (awaitingText) return;
    if (editing) {
      move.current?.(point);
      return;
    }
    revealWhole();
    showChanges(undefined);
    setTopTocOpen(false);
    if (phone) setCommentsCollapsed(true);
    // Also in a guide, what the saver has is its to go on with, as are words whose last save got no answer: it looks first.
    if (!byHand || saver?.holds() || docDrafts.get(info.ref)?.sent !== undefined) {
      const going = saving.begin(saidToReopen);
      return setEditing({ itself: true, point: unsavedDraft === undefined ? point : { pos: 0 }, base: info.version, initial: going.text(), baseline: undefined, restoredDraft: undefined });
    }
    const saved = docDrafts.get(info.ref);
    if (saved !== undefined && saved.baseVersion === info.version && saved.content === content) {
      docDrafts.clear(info.ref, saved);
      setEditing({ itself: false, point, base: info.version, initial: content, baseline: content, restoredDraft: undefined });
      return;
    }
    setDirty(saved !== undefined);
    setEditing(
      saved === undefined
        ? { itself: false, point, base: info.version, initial: content, baseline: content, restoredDraft: undefined }
        : {
            itself: false,
            point: { pos: 0 },
            base: saved.baseVersion,
            initial: saved.content,
            baseline: info.version === saved.baseVersion ? content : undefined,
            restoredDraft: saved,
          },
    );
  };

  const drafts = draftsOf(all);
  const loadedOpenCount = threads.filter(
    (thread) => thread.root.state === "published" && thread.root.resolved === null,
  ).length;
  const openCount = comments.data !== undefined ? loadedOpenCount : info.open_comments;
  const hasUnseenCommentActivity = (comments.data?.unseen_comments ?? 0) > 0;
  const commentsToggle = describeDocCommentsToggle({
    collapsed: commentsCollapsed,
    openCount,
    draftCount: drafts.length,
    hasUnseenActivity: hasUnseenCommentActivity,
  });

  /** What is settled or put away is the Doc with the last words in it. */
  const withLastWords = async <T,>(then: () => Promise<T>): Promise<T> => {
    if (editing?.itself === true) closeEditor();
    if (live !== undefined) await saver?.clean();
    return then();
  };
  const setStatus = (status: "settled" | "working"): void => {
    withLastWords(() => api.setDocStatus(info.ref, status)).then(refresh, (failure: unknown) => reportFailure(`${info.ref} was not ${status === "settled" ? "settled" : "reopened"}`, messageOf(failure)));
  };

  // Archiving keeps the Doc for the record and out of the default list; unarchiving makes it working, whatever it was.
  const setArchived = (archived: boolean): void => {
    withLastWords(() => api.updateDoc(info.ref, { archived }))
      .then(refresh, (failure: unknown) => reportFailure(`${info.ref} was not ${archived ? "archived" : "unarchived"}`, messageOf(failure)));
  };

  const canPin = info.status !== "archived";
  const pinned = canPin && isDocPinned(info);
  const handleTogglePin = (): void => {
    togglePin({ id: info.conversation_id, target: info.ref, kind: "doc" });
  };

  const discussion = discussionOf(info.conversation_id, doc.data.has_discussion, docInbox.data);
  const actions: MenuAction[] = [
    ...(phone && canPin ? [{ label: pinned ? "Unpin" : "Pin", onSelect: handleTogglePin }] : []),
    ...(!phone && guides?.length === 0 && editing === undefined && info.status === "working" && unsavedDraft === undefined ? [{ label: "Edit", handsOffFocus: true, onSelect: () => enterEditing() }] : []),
    ...(discussion.visible ? [] : [{ label: "Start discussion", onSelect: () => openDiscussion(info.ref) }]),
    ...(reading || live !== undefined
      ? [
          { label: "Rename", handsOffFocus: true, onSelect: () => setRenaming(moreButtonRef.current) },
          { label: "Move", handsOffFocus: true, onSelect: () => setMoving(true) },
          ...(info.status === "settled"
            ? [{ label: "Reopen", onSelect: () => setStatus("working") }]
            : info.status === "working"
              ? [{ label: "Settle", onSelect: () => setStatus("settled") }]
              : []),
          info.status === "archived"
            ? { label: "Unarchive", onSelect: () => setArchived(false) }
            : { label: "Archive", onSelect: () => setArchived(true) },
        ]
      : []),
  ];

  const moreMenu = (
    <MoreMenu triggerRef={moreButtonRef} label={`More actions for ${info.ref}`} align="end" actions={actions} />
  );
  const inToc = phone && showToc;
  const commentsButton = (
    <button
      ref={commentsButtonRef}
      type="button"
      aria-pressed={commentsVisible}
      aria-controls={DOC_COMMENTS_ID}
      title={commentsToggle.title}
      onClick={toggleCommentsPane}
      className={inToc
        ? INLINE_QUIET_BUTTON
        : phone ? `${ICON_LABEL_BUTTON} min-w-7` : commentsVisible ? PRESSED_BUTTON : OUTLINE_BUTTON}
    >
      <Icon name="thread" className="size-3.5" />
      <span className={phone && !inToc ? "sr-only" : "@max-xl/pane:sr-only"}>Comments</span>
      {commentsToggle.badge !== undefined && (
        <span className={`inline-flex min-w-4 shrink-0 items-center justify-center rounded px-1 text-[11px] leading-4 font-semibold tabular-nums ${COMMENTS_BADGE_CLASS[commentsToggle.badge.tone]}`}>
          {commentsToggle.badge.text}
          {commentsToggle.badge.srSuffix !== "" && <span className="sr-only">{commentsToggle.badge.srSuffix}</span>}
        </span>
      )}
    </button>
  );

  const canWrite = !awaitingText && live?.problem?.kind !== "taken" && (editing !== undefined || live?.unsaved === true || (unsavedDraft === undefined && info.status === "working"));
  const reopens = info.status === "settled" && !byHand;
  const canTick = canWrite && !byHand && changesFrom === undefined;
  const presses = docPresses({
    pressed,
    on: canTick,
    phone,
    content,
    end: () => proseRef.current?.getBoundingClientRect().bottom ?? 0,
    tick: editing && ((pos) => hands.current?.tick(pos)),
    change: (text) => saving.begin().change(text),
    write: enterEditing,
  });
  const editorProps = editing && {
    prose: proseRef,
    scope: readingScope,
    point: editing.point,
    move,
    format,
    onWriting,
    onPreview: setPreview,
    onSelection: (from: number, to: number) => {
      const text = editing.itself ? saver?.text() ?? content : content;
      if (editing.itself || reading) setSelection(from === to ? undefined : checkQuote(text.slice(from, to), text, from));
    },
  };

  const activeTocItem = outline.toc.find((item) => item.slug === activeSlug);
  /** The text as it is written now, as far as it is known. What the page draws of the block with the cursor is older. */
  const written = editing === undefined ? content : editing.itself ? saver?.text() : dirty ? undefined : editing.baseline;
  const liveQuoteCheck = reading || (selection?.ok === true && checkQuote(selection.quote, savedText).ok) ? selection : undefined;

  return (
    <>
      <PageHeader data-doc-toolbar="">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          {(!inside || fromActivity) && <BackLink
            href={backTo ?? DOCS_HASH}
            label={fromActivity ? "Back to Activity" : listedFrom !== undefined ? backLabelFor(listedFrom) : "Back to all Docs"}
            always
            onClick={(event) => {
              if (backTo === undefined || !isPlainLeftClick(event)) return;
              event.preventDefault();
              goBackFromPage();
            }}
          />}
          {!inside && !unmade && <RefStub text={info.ref} />}
          <h1 className="min-w-0 truncate text-[15px] leading-snug font-semibold" title={info.title}>
            {info.title}
          </h1>
          {!phone && canPin && !unmade && (
            <button
              type="button"
              aria-label={pinned ? `Unpin ${info.ref}` : `Pin ${info.ref}`}
              title={pinned ? "Unpin" : "Pin"}
              aria-pressed={pinned}
              onClick={handleTogglePin}
              className={ICON_BUTTON}
            >
              <PinIcon pinned={pinned} className={`size-4 ${pinned ? "text-ink-950 dark:text-ink-50" : ""}`} />
            </button>
          )}
        </div>
        <div className="ml-auto flex shrink-0 items-center gap-1 md:gap-2">
          <DocSaveState view={live} info={info} fresh={fresh} />
          {discussion.visible && (
            <a href={hashForTarget(info.ref)} className={QUIET_BUTTON} title="Open the chat about this Doc" onClick={(event) => {
              if (!isPlainLeftClick(event)) return;
              event.preventDefault();
              openDiscussion(info.ref);
            }}>
              {!phone && <span className="@max-xl/pane:hidden">Discussion</span>}
              <span className={phone ? undefined : "hidden @max-xl/pane:inline"}>Chat</span>
              <UnreadBadge unread={discussion.unread} />
            </a>
          )}
          {!inToc && !unmade && commentsButton}
          {phone && !unmade && moreMenu}
          {/* An empty Doc is begun where its text will be. */}
          {editing === undefined && !awaitingText && !(content === "" && canWrite) && (phone || info.status !== "working" || (guides?.length ?? 0) > 0) && (
            <button type="button" className={PRIMARY_BUTTON} onClick={() => enterEditing(undefined, reopens)}>
              {unsavedDraft !== undefined && (
                <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-amber-400" />
              )}
              <span>{reopens ? "Reopen and edit" : "Edit"}</span>
            </button>
          )}
          {!phone && !unmade && moreMenu}
        </div>
      </PageHeader>
      {moving && (
        <MoveDocDialog
          info={info}
          opener={moreButtonRef}
          onClose={() => setMoving(false)}
          onMove={(folder) => api.updateDoc(info.ref, { folder }).then(refresh)}
        />
      )}
      {renaming !== null && (
        <RenameDocDialog
          info={info}
          heading={otherHeading}
          finalFocus={() => (renaming.isConnected ? renaming : moreButtonRef.current)}
          onClose={() => setRenaming(null)}
          onRenamed={() => {
            // Named as its heading, the Doc loses the line whose button may have opened this.
            setRenaming(moreButtonRef.current);
            return refresh();
          }}
        />
      )}
      {awaitingText && !editing && (
        <div className="flex items-center gap-2 px-4 py-2 text-sm">
          {doc.isFetching ? <span role="status">Saved. Loading the latest text…</span> : (
            <>
              <span role="alert" className={ALERT}>Saved. The latest text could not be loaded.</span>
              <button type="button" className={OUTLINE_BUTTON} onClick={() => void doc.refetch()}>Retry</button>
            </>
          )}
        </div>
      )}
      {landingNote !== undefined && landingNoteHidden !== landingNote && editing === undefined && (
        // Outside the scrolling text, so it stays in view where the link landed (T-556).
        <p role="status" data-doc-section-note="" className={`${NOTICE_BAR} flex items-start gap-2 px-4 py-2 text-sm`}>
          <span className="min-w-0 flex-1">{landingNote}</span>
          <button type="button" className="shrink-0 text-xs underline" onClick={() => setLandingNoteHidden(landingNote)}>
            Dismiss
          </button>
        </p>
      )}
      {onlyHeading !== undefined && changesFrom === undefined && (
        <DocOnlyBar title={info.title} headings={outline.headings} heading={onlyHeading} titleSlug={outline.omittedLeadingH1Slug} onShow={showOnly} onLeave={showWhole} />
      )}
      <div
        ref={readerRef}
        data-doc-scroll-wrap
        className="relative flex min-h-0 flex-1 flex-col overflow-hidden bg-paper min-[72rem]:flex-row min-[72rem]:justify-center dark:bg-ink-900"
      >
        <div
          ref={scrollWrapRef}
          data-review={(sideBySide && commentsVisible) || undefined}
          className={`doc-reader relative flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto md:overflow-hidden ${holdsPlace}`}
        >
          {showToc && (
            <DocTopToc
              toc={outline.toc}
              activeItem={activeTocItem}
              comments={inToc ? <span className="mr-2 flex shrink-0 items-center border-l border-hairline pl-1.5">{commentsButton}</span> : null}
              open={topTocOpen}
              onToggle={() => {
                if (phone && commentsVisible) setCommentsCollapsed(true);
                setTopTocOpen((now) => !now);
              }}
              onSelect={selectInToc}
            />
          )}
          <div className="doc-reader-body mx-auto flex w-full min-w-0 max-w-[76.5rem] flex-col md:min-h-0 md:flex-1">
            {showToc && (
              <DocSideToc
                toc={outline.toc}
                activeSlug={activeSlug}
                onSelect={selectInToc}
              />
            )}
            <article
              ref={articleRef}
              data-doc-article
              aria-label={unmade ? "The new Doc" : `Text of ${info.ref}`}
              className={`min-w-0 px-4 py-3 md:min-h-0 md:flex-1 md:overflow-y-auto md:px-6 md:py-[18px] md:after:block md:after:h-36 min-[72rem]:px-8 ${holdsPlace}`}
              onMouseUp={syncProseSelection}
              onKeyUp={syncProseSelection}
              {...presses}
            >
              {onlyHeading === undefined && <DocMasthead
                info={info}
                blocks={blocks}
                actorsByHandle={actorsByHandle}
                // Earlier versions are for the owner's comparison on the page, as a quoted passage's change is.
                view={(reading || live !== undefined) && showViews && me.kind === "human" && me.role === "owner" ? (changesFrom === undefined ? "text" : "changes") : undefined}
                onView={(view) => {
                  if (editing) closeEditor();
                  showChanges(view === "changes" ? info.version - 1 : undefined);
                }}
                fresh={fresh}
                canName={fresh !== undefined || (info.status === "working" && (phone ? editing !== undefined : reading || live !== undefined))}
                onDown={() => canWrite && enterEditing({ pos: 0 })}
                showTitle={showTitle}
                showName={otherHeading !== undefined}
                onRename={reading || live !== undefined ? setRenaming : undefined}
                unsavedDraft={awaitingText ? undefined : unsavedDraft}
                onResumeDraft={() => enterEditing()}
                onDiscardDraft={() => {
                  if (unsavedDraft !== undefined) docDrafts.clear(info.ref, unsavedDraft);
                }}
              />}
              {!inside && !unmade && onlyHeading === undefined && <OutcomeProgress docRef={info.ref} />}
              {changesFrom !== undefined ? (
                <DocChanges
                  current={doc.data}
                  base={changesFrom}
                  onBase={showChanges}
                  outline={outline}
                  onShown={setChangesShown}
                  onShowInText={(start, end) => inTextThen(() => onJumpToQuote(start, end))}
                />
              ) : content === "" && !editing ? (
                <EmptyDoc canWrite={canWrite} onWrite={() => enterEditing({ pos: 0 })} />
              ) : (
                <div ref={proseRef} className="doc-prose print:[&_[data-doc-outside]]:hidden" {...under.taps}>
                  <StillText prose={proseRef} scope={readingScope} content={content} on={editing === undefined} />
                  <DocUnderPlaces under={under}>
                    <DocMarksContext value={docMarks}>
                      <DocTicksContext value={canTick}><Markdown text={content} breaks={false} docReading={docReading} /></DocTicksContext>
                    </DocMarksContext>
                  </DocUnderPlaces>
                  {under.open.map(under.panel)}
                </div>
              )}
              <footer data-doc-colophon className="doc-print-colophon">
                {formatDocPrintColophon(info)}
              </footer>
              {onlyHeading === undefined && !unmade && <ReferencedIn refText={info.ref} className="mx-auto mt-12 max-w-[43rem] border-t border-hairline pt-3 print:hidden" />}
            </article>
          </div>
          <DocSelectionComments
            enabled={inText && !unmade}
            prose={proseRef}
            scope={readingScope}
            canEditBlock={canWrite}
            saved={{ content: savedText, blocks: savedDoc.sourceBlocks }}
            allSaved={written === savedText}
            onEdit={enterEditing}
            onPrepare={prepareDocEditor}
            docRef={info.ref}
            content={content}
            outline={outline}
            state={newComment}
            // On a phone its bar would lie under the one the Doc is saved with.
            selection={unmade || (phone && editing !== undefined) ? undefined : liveQuoteCheck}
            writing={writing}
            onFormat={(what) => formatSelected(what, selection, enterEditing)}
            phone={phone}
            paneVisible={commentsVisible}
            articleRef={articleRef}
            blockOf={readingScope.findBlockId}
            revealBlock={revealBlock}
            openPane={openNewComment}
            onTask={newTask}
            raised={newsShown}
          />
          {newsShown && (
            <DocNewsLine
              current={doc.data}
              outline={savedDoc.outline}
              editors={editors}
              news={news}
              onCompare={(from) => {
                revealWhole();
                showChanges(from);
              }}
              onDismiss={() => setSeenVersion(info.version)}
            />
          )}
          {live !== undefined && saver !== undefined && (
            <LiveBar doc={doc.data} saver={saver} view={live} hands={hands} fresh={fresh} editor={editorProps} editors={editors} phone={phone} onClose={closeEditor} />
          )}
          {editing?.itself === false && (
            <Editing
              editors={editors}
              live={editorProps!}
              onDirty={setDirty}
              dirty={dirty}
              doc={doc.data}
              base={editing.base}
              initial={editing.initial}
              baseline={editing.baseline}
              restoredDraft={editing.restoredDraft}
              drafts={drafts.map(({ number }) => number)}
              guideOf={guides ?? []}
              onClose={closeEditor}
              onLaidOn={(base, baseline) => setEditing((now) => now && { ...now, base, baseline })}
              onSaved={(stored) => {
                queries.setQueryData<number>(savedKey, (previous) => Math.max(previous ?? 0, stored));
                return refresh();
              }}
            />
          )}
        </div>
        <DocComments
          docRef={info.ref}
          outline={outline}
          comments={all}
          threads={threads}
          actorsByHandle={actorsByHandle}
          fallbackOpenCount={info.open_comments}
          loading={comments.isPending}
          loadError={comments.data === undefined ? comments.error : null}
          visible={commentsVisible}
          onCollapse={collapseCommentsFromPane}
          commentBoxRef={commentBoxRef}
          liveQuote={liveQuoteCheck}
          newComment={newComment}
          editing={!reading && live === undefined}
          onPublish={(numbers) => (live?.unsaved === true && saver !== undefined ? saver.publish(numbers) : api.publishReview(docRef, numbers))}
          highlightedCommentNumber={highlight?.commentNumber}
          activeCommentNumber={activeComment}
          forMe={forMe.numbers}
          landingComment={landingComment}
          onJumpToQuote={(start, end) => inTextThen(() => onJumpToQuote(start, end))}
          onJumpToSection={(slug) => inTextThen(() => jumpToHeadingSlug(slug, { updateUrl: true, highlight: true }))}
        />
      </div>
      {editing === undefined && !unmade && <DocForMeFoot docRef={info.ref} forMe={forMe} comments={all} />}
    </>
  );
}
