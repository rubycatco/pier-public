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
  type RefObject,
} from "react";

import {
  type ActorDto,
  type DocCommentDto,
  type DocCommentsResponse,
  type DocDto,
} from "@pier/shared/protocol";
import {
  AgentTag,
  ALERT,
  BackLink,
  CHIP,
  CHIP_BUTTON,
  FIELD,
  Icon,
  ICON_BUTTON,
  ICON_LABEL_BUTTON,
  INLINE_QUIET_BUTTON,
  NOTICE,
  NOTICE_BAR,
  OUTLINE_BUTTON,
  PAGE_NOTICE,
  PinIcon,
  PRESSED_BUTTON,
  PRIMARY_BUTTON,
  QUIET_BUTTON,
  TONE,
  UnreadBadge,
} from "@pier/design/bits";
import { BOTTOM_SHEET, MoreMenu, reportFailure, toasts, type MenuAction } from "@pier/design/kit";

import { ApiError } from "../api/client.ts";
import { discussionOf, openDiscussion } from "../docs/discussion.ts";
import type { DocEditDraft } from "../docs/docEditDrafts.ts";
import {
  applyDocReadToComments,
  checkQuote,
  describeDocCommentsToggle,
  docCommentsPaneStore,
  draftsOf,
  formatDocPrintColophon,
  hasPendingDocComments,
  hasUnsavedDocDraft,
  headingUnlikeName,
  holdsComment,
  isCommentSubmitChord,
  shouldShowMastheadTitle,
  threadsOf,
  type DocCommentsBadgeTone,
  type QuoteCheck,
  type Thread,
} from "../docs/docPage.ts";
import {
  activeTocSlugFromTops,
  createDocReadingScope,
  extractDocOutline,
  parseDoc,
  findHeadingForSectionParam,
  resolveCommentAnchor,
  type DocHeading,
  type DocOutline,
  type OpenAnchoredComment,
} from "../docs/toc.ts";
import { clearPassage, pendingPassage, quotedBlock, subscribePassage } from "../docs/passageLink.ts";
import { headingPath } from "../docs/docSection.ts";
import { landDocSection, sectionLandingNote } from "../docs/sectionLanding.ts";
import { selectedQuote } from "../docs/docSelection.ts";
import { useCommentPassageMarks } from "./useCommentPassageMarks.ts";
import { useWhoChanged } from "./useWhoChanged.ts";
import { StillText } from "./stillText.ts";
import { docSelectionOffer } from "../docs/docCommentPopup.ts";
import { backLabelFor, currentPushedFrom, goBackFromPage, stateAbove } from "../backTo.ts";
import { originList } from "../docs/visits.ts";
import { Markdown, preloadRichBlocks, type DocReadingOptions } from "../messages/Markdown.tsx";
import { detailHash, paneRoute } from "../paneRoute.ts";
import { InsidePane, usePaneCovered } from "./PaneContext.ts";
import { ACTIVITY_HASH, DOCS_HASH, INBOX_HASH, hashForDoc, hashForTarget, isPlainLeftClick, navigateHash } from "../routes.ts";
import { patchQueryData, queryPrefix } from "../sync/queryRefresh.ts";
import { formatTime } from "../time.ts";
import { PageHeader, PageSkyAhead } from "./PageSky.tsx";
import { docBlocks, firstVisibleBlock, type EditPoint, type Span } from "../docs/docBlocks.ts";
import { Editing, prepareDocEditor } from "./DocEditing.tsx";
import { docComponents, DocMarksContext, type DocMarks } from "./DocMarkdown.tsx";
import { revealFold } from "./DocFolds.tsx";
import { DocChanges } from "./DocChanges.tsx";
import { DocCommentChange } from "./DocCommentChange.tsx";
import { DocCommentComposer } from "./DocCommentComposer.tsx";
import { DocSelectionComments } from "./DocSelectionComments.tsx";
import { useDocNewTask } from "./DocNewTask.tsx";
import { commentFailure, useDocCommentDraft, useDocReplies, type DocCommentDraftState, type DocReplies } from "./useDocCommentDraft.ts";
import { MoveDocDialog } from "./DocFolder.tsx";
import { DocMasthead } from "./DocMasthead.tsx";
import { DocOnlyBar, useDocOnly } from "./DocOnly.tsx";
import { RenameDocDialog } from "./DocRename.tsx";
import { DocUnderPlaces, useDocUnder } from "./DocUnder.tsx";
import { DocSideToc, DocTopToc } from "./DocToc.tsx";
import { useEscapeLayer } from "./KeyboardShortcuts.tsx";
import { OutcomeProgress } from "./OutcomeProgress.tsx";
import { scrollItself, showItself } from "./pageScroll.ts";
import { ReferencedIn } from "./References.tsx";
import { useMentions } from "./Mentions.tsx";
import {
  messageOf,
  useActors,
  useDoc,
  useDocComments,
  useDocInbox,
  useDocPins,
  useDocSideCommentsLayout,
  useDesktopSidebarLayout,
  usePageVisible,
  useSession,
} from "./session.ts";
import { useSameValue } from "./sameValue.ts";
import { Who } from "./Who.tsx";
import { RefStub } from "./RefStub.tsx";

// A Doc's Task views and html blocks draw with it, not a moment after.
preloadRichBlocks();

const DOC_COMMENTS_ID = "doc-comments";
const NO_COMMENTS: readonly DocCommentDto[] = [];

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

/** A Doc: its text or the editor, its Table of Contents, and its comments beside it. Mount it with the reference as its key. */
export function DocPage({
  docRef,
  comment: requestedComment,
  section,
  heading: sectionHeading,
  only = false,
}: {
  readonly docRef: string;
  readonly comment?: number | undefined;
  readonly section?: string | undefined;
  /** The heading the link named with `section` (`D-46 §7「4. 提议」`): it wins over the number (T-556). */
  readonly heading?: string | undefined;
  /** Show that section alone (`DocOnly.tsx`). */
  readonly only?: boolean | undefined;
}) {
  const { api, docDrafts, docCommentDrafts, me, refreshAfterMutation } = useSession();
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
  const move = useRef<((point: EditPoint) => void) | undefined>(undefined);
  /** The earlier version the Changes view compares with; none while the text shows. */
  const [changesFrom, setChangesFrom] = useState<number>();
  /** The Doc as of the changes drawn last: what the reader has seen while they show. */
  const [changesShown, setChangesShown] = useState<DocDto>();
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
  const backTo = fromActivity ? (history.state.fromActivity === INBOX_HASH ? INBOX_HASH : ACTIVITY_HASH) : listedFrom ?? originList(api, docRef);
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

  const doc = useDoc(docRef);
  const docInbox = useDocInbox();
  // The PUT returns a version, but only the next GET contains the merged text.
  // Keep this lower bound in the session cache even if the writer leaves during the PUT.
  const savedKey = ["savedDocVersion", docRef];
  const savedVersion = useQuery<number>({ queryKey: savedKey, queryFn: skipToken, initialData: 0 });
  const awaitingText = (savedVersion.data ?? 0) > (doc.data?.doc.version ?? 0);
  const reading = !awaitingText && (editing === undefined || (!dirty && editing.base === doc.data?.doc.version));
  const commentsShownOnScreen = pageVisible && !awaitingText && doc.data !== undefined && commentsVisible;
  const shownDoc = useMemo(() => {
    if (!pageVisible || doc.data === undefined) return undefined;
    // While Changes show, a new version counts as seen once its changes are drawn, not while they load or fail.
    if (reading) return changesFrom === undefined ? doc.data.doc : changesShown;
    // Comments opened beside unsaved words are read too, with the version those words lie on (T-1970).
    return editing !== undefined && commentsShownOnScreen ? { ...doc.data.doc, version: editing.base } : undefined;
  }, [pageVisible, doc.data, reading, changesFrom, changesShown, editing, commentsShownOnScreen]);
  const comments = useDocComments(docRef);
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
  const landingState: unknown = fromActivity ? history.state?.comment : requestedComment;
  const landingComment = typeof landingState === "number" && Number.isSafeInteger(landingState) ? landingState : undefined;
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
    showItself(card);
  }, [commentsCollapsed, comments.data, doc.data, landingComment]);

  const content = preview ?? editing?.initial ?? doc.data?.content ?? "";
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
      all.flatMap((comment) =>
        comment.reply_to === null &&
        comment.resolved === null &&
        comment.anchor !== null &&
        comment.anchor.start !== null &&
        content.slice(comment.anchor.start, comment.anchor.end) === comment.anchor.quote
          ? [{ number: comment.number, start: comment.anchor.start, end: comment.anchor.end }]
          : [],
      ),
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
  useWhoChanged(proseRef, doc.isFetchedAfterMount || !doc.isStale ? doc.data : undefined, content, readingScope, me.handle);

  const inText = reading && changesFrom === undefined;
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

  // Passive scroll-spy: updates ToC highlight without touching browser history or location.hash.
  useEffect(() => {
    const wrap = scrollWrapRef.current;
    if (wrap === null || !outline.showToc) return;

    let rafId = 0;
    const measure = (): void => {
      rafId = 0;
      if (Date.now() < programmaticScrollUntilRef.current) return;
      const article = articleRef.current;
      if (article === null) return;
      const articleOverflow = getComputedStyle(article).overflowY;
      const articleScrolls = articleOverflow === "auto" || articleOverflow === "scroll";
      const scroller = articleScrolls ? article : wrap;
      const scrollerRect = scroller.getBoundingClientRect();
      const topTocEl = wrap.querySelector<HTMLElement>(".doc-toc-top");
      const topTocHeight =
        !articleScrolls && topTocEl !== null && getComputedStyle(topTocEl).display !== "none"
          ? topTocEl.getBoundingClientRect().height
          : 0;
      const visibleTop = scrollerRect.top + topTocHeight;
      const viewportHeight = Math.max(1, scrollerRect.height - topTocHeight);
      const atBottom = scroller.scrollTop > 0 && scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 8;

      const tops = outline.toc.flatMap((item) => {
        const element = articleRef.current?.querySelector<HTMLElement>(`#${CSS.escape(item.domId)}`) ?? null;
        return element === null || element.hasAttribute("data-doc-folded") ? [] : [{ slug: item.slug, top: element.getBoundingClientRect().top - visibleTop }];
      });

      if (atBottom && pinnedSlugRef.current !== undefined) {
        const pinnedTop = tops.find((entry) => entry.slug === pinnedSlugRef.current)?.top;
        if (pinnedTop !== undefined && pinnedTop >= -16 && pinnedTop <= viewportHeight) {
          setActiveSlug(pinnedSlugRef.current);
          return;
        }
      }
      pinnedSlugRef.current = undefined;
      setActiveSlug(activeTocSlugFromTops(tops, { thresholdPx: 56, atBottom, viewportHeight }));
    };

    const onScroll = (): void => {
      if (rafId === 0) rafId = requestAnimationFrame(measure);
    };
    wrap.addEventListener("scroll", onScroll, { passive: true, capture: true });
    window.addEventListener("resize", onScroll, { passive: true });
    measure();
    return () => {
      wrap.removeEventListener("scroll", onScroll, { capture: true });
      window.removeEventListener("resize", onScroll);
      if (rafId !== 0) cancelAnimationFrame(rafId);
    };
  }, [commentsCollapsed, doc.data?.doc.id, editing, outline]);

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
      onCopySectionLink,
      onlySlug: onlyHeading?.slug,
      onShowOnly: showOnly,
      onSelectComment: onSelectCommentBadge,
    }),
    [onCopySectionLink, onlyHeading?.slug, showOnly, onSelectCommentBadge, outline.omittedLeadingH1Slug, readingScope],
  );
  const docMarks = useMemo<DocMarks>(
    () => ({ copiedSlug, blockId: highlight?.blockId, row: highlight?.row, headingSlug: highlight?.headingSlug }),
    [copiedSlug, highlight?.blockId, highlight?.row, highlight?.headingSlug],
  );

  const refresh = useCallback((): Promise<void> => refreshAfterMutation(queryPrefix("docs")), [refreshAfterMutation]);
  const newComment = useDocCommentDraft(docRef, doc.data?.content ?? "", refresh);
  const newTask = useDocNewTask(doc.data?.doc, doc.data?.content ?? "");
  const closeEditor = useCallback(() => {
    setSelection(undefined);
    setEditing(undefined);
    setDirty(false);
    setPreview(undefined);
  }, []);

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
  // Of the saved text, so that no line comes or goes above a heading while someone types in it.
  const otherHeading = headingUnlikeName(info.title, savedText, savedDoc.outline);
  void draftRevision;
  const storedDraft = editing ? undefined : docDrafts.get(info.ref);
  const unsavedDraft = hasUnsavedDocDraft(storedDraft, info.version, content) ? storedDraft : undefined;

  const enterEditing = (point = firstVisibleBlock(proseRef.current, readingScope)): void => {
    if (awaitingText) return;
    if (editing) {
      move.current?.(point);
      return;
    }
    revealWhole();
    showChanges(undefined);
    setTopTocOpen(false);
    if (phone) setCommentsCollapsed(true);
    const saved = docDrafts.get(info.ref);
    if (saved !== undefined && saved.baseVersion === info.version && saved.content === content) {
      docDrafts.clear(info.ref, saved);
      setEditing({ point, base: info.version, initial: content, baseline: content, restoredDraft: undefined });
      return;
    }
    setDirty(saved !== undefined);
    setEditing(
      saved === undefined
        ? { point, base: info.version, initial: content, baseline: content, restoredDraft: undefined }
        : {
            point: { pos: 0 },
            base: saved.baseVersion,
            initial: saved.content,
            baseline: info.version === saved.baseVersion ? content : undefined,
            restoredDraft: saved,
          },
    );
  };

  const drafts = draftsOf(all);
  const loadedOpenCount = threadsOf(all).filter(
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

  const setStatus = (status: "settled" | "working"): void => {
    api.setDocStatus(info.ref, status).then(refresh, (failure: unknown) => reportFailure(`${info.ref} was not ${status === "settled" ? "settled" : "reopened"}`, messageOf(failure)));
  };

  // Archiving keeps the Doc for the record and out of the default list; unarchiving makes it working, whatever it was.
  const setArchived = (archived: boolean): void => {
    api
      .updateDoc(info.ref, { archived })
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
    ...(discussion.visible ? [] : [{ label: "Start discussion", onSelect: () => openDiscussion(info.ref) }]),
    ...(reading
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
  const inToc = phone && outline.showToc;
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
      <span className={phone && !inToc ? "sr-only" : undefined}>Comments</span>
      {commentsToggle.badge !== undefined && (
        <span className={`inline-flex min-w-4 shrink-0 items-center justify-center rounded px-1 text-[11px] leading-4 font-semibold tabular-nums ${COMMENTS_BADGE_CLASS[commentsToggle.badge.tone]}`}>
          {commentsToggle.badge.text}
          {commentsToggle.badge.srSuffix !== "" && <span className="sr-only">{commentsToggle.badge.srSuffix}</span>}
        </span>
      )}
    </button>
  );

  const activeTocItem = outline.toc.find((item) => item.slug === activeSlug);
  const liveQuoteCheck = reading ? selection : undefined;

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
          {!inside && <RefStub text={info.ref} />}
          <h1 className="min-w-0 truncate text-[15px] leading-snug font-semibold" title={info.title}>
            {info.title}
          </h1>
          {!phone && canPin && (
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
          {discussion.visible && (
            <a href={hashForTarget(info.ref)} className={QUIET_BUTTON} title="Open the chat about this Doc" onClick={(event) => {
              if (!isPlainLeftClick(event)) return;
              event.preventDefault();
              openDiscussion(info.ref);
            }}>
              {phone ? "Chat" : "Discussion"}
              <UnreadBadge unread={discussion.unread} />
            </a>
          )}
          {!inToc && commentsButton}
          {phone && moreMenu}
          {editing === undefined && !awaitingText && (
            <button type="button" className={PRIMARY_BUTTON} onClick={() => enterEditing()}>
              {unsavedDraft !== undefined && (
                <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-amber-400" />
              )}
              <span>Edit</span>
            </button>
          )}
          {!phone && moreMenu}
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
          onRename={(title) => api.updateDoc(info.ref, { title }).then(() => {
            // Named as its heading, the Doc loses the line whose button may have opened this.
            setRenaming(moreButtonRef.current);
            return refresh();
          })}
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
          {outline.showToc && (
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
            {outline.showToc && (
              <DocSideToc
                toc={outline.toc}
                activeSlug={activeSlug}
                onSelect={selectInToc}
              />
            )}
            <article
              ref={articleRef}
              data-doc-article
              aria-label={`Text of ${info.ref}`}
              className={`min-w-0 px-4 py-3 md:min-h-0 md:flex-1 md:overflow-y-auto md:px-6 md:py-[18px] min-[72rem]:px-8 ${holdsPlace}`}
              onMouseUp={syncProseSelection}
              onKeyUp={syncProseSelection}
            >
              {onlyHeading === undefined && <DocMasthead
                info={info}
                blocks={blocks}
                actorsByHandle={actorsByHandle}
                // Earlier versions are for the owner's comparison on the page, as a quoted passage's change is.
                view={reading && info.version > 1 && me.kind === "human" && me.role === "owner" ? (changesFrom === undefined ? "text" : "changes") : undefined}
                onView={(view) => {
                  if (editing) closeEditor();
                  showChanges(view === "changes" ? info.version - 1 : undefined);
                }}
                showTitle={shouldShowMastheadTitle(content, outline)}
                showName={otherHeading !== undefined}
                onRename={reading ? setRenaming : undefined}
                unsavedDraft={awaitingText ? undefined : unsavedDraft}
                onResumeDraft={() => enterEditing()}
                onDiscardDraft={() => {
                  if (unsavedDraft !== undefined) docDrafts.clear(info.ref, unsavedDraft);
                }}
              />}
              {!inside && onlyHeading === undefined && <OutcomeProgress docRef={info.ref} />}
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
                <p className="text-sm text-ink-500">The Doc is empty. Edit it to write the first version.</p>
              ) : (
                <div ref={proseRef} className="doc-prose print:[&_[data-doc-outside]]:hidden" {...under.taps}>
                  <StillText prose={proseRef} scope={readingScope} content={content} on={editing === undefined} />
                  <DocUnderPlaces under={under}>
                    <DocMarksContext value={docMarks}>
                      <Markdown text={content} breaks={false} docReading={docReading} />
                    </DocMarksContext>
                  </DocUnderPlaces>
                  {under.open.map(under.panel)}
                </div>
              )}
              <footer data-doc-colophon className="doc-print-colophon">
                {formatDocPrintColophon(info)}
              </footer>
              {onlyHeading === undefined && <ReferencedIn refText={info.ref} className="mx-auto mt-12 max-w-[43rem] border-t border-hairline pt-3 print:hidden" />}
            </article>
          </div>
          <DocSelectionComments
            enabled={inText}
            prose={proseRef}
            scope={readingScope}
            canEditBlock={!awaitingText && (editing !== undefined || (unsavedDraft === undefined && info.status === "working"))}
            onEdit={enterEditing}
            onPrepare={prepareDocEditor}
            docRef={info.ref}
            content={content}
            outline={outline}
            state={newComment}
            selection={liveQuoteCheck}
            phone={phone}
            paneVisible={commentsVisible}
            articleRef={articleRef}
            blockOf={readingScope.findBlockId}
            revealBlock={revealBlock}
            openPane={openNewComment}
            onTask={newTask}
          />
          {editing && (
            <Editing
              live={{
                prose: proseRef,
                scope: readingScope,
                point: editing.point,
                move,
                onPreview: setPreview,
                onSelection: (from, to) => {
                  if (reading) setSelection(from === to ? undefined : checkQuote(content.slice(from, to), content, from));
                },
              }}
              onDirty={setDirty}
              dirty={dirty}
              doc={doc.data}
              base={editing.base}
              initial={editing.initial}
              baseline={editing.baseline}
              restoredDraft={editing.restoredDraft}
              drafts={drafts.length}
              onClose={closeEditor}
              onLaidOn={(base, baseline) => setEditing((now) => now && { ...now, base, baseline })}
              onSaved={(version) => {
                queries.setQueryData<number>(savedKey, (previous) => Math.max(previous ?? 0, version));
                return refresh();
              }}
            />
          )}
        </div>
        <Comments
          docRef={info.ref}
          outline={outline}
          comments={all}
          actorsByHandle={actorsByHandle}
          fallbackOpenCount={info.open_comments}
          loading={comments.isPending}
          loadError={comments.data === undefined ? comments.error : null}
          visible={commentsVisible}
          onCollapse={collapseCommentsFromPane}
          commentBoxRef={commentBoxRef}
          liveQuote={liveQuoteCheck}
          newComment={newComment}
          editing={!reading}
          highlightedCommentNumber={highlight?.commentNumber}
          activeCommentNumber={activeComment}
          landingComment={landingComment}
          onJumpToQuote={(start, end) => inTextThen(() => onJumpToQuote(start, end))}
          onJumpToSection={(slug) => inTextThen(() => jumpToHeadingSlug(slug, { updateUrl: true, highlight: true }))}
        />
      </div>
    </>
  );
}

interface CommentsProps {
  readonly docRef: string;
  readonly outline: DocOutline;
  readonly comments: readonly DocCommentDto[];
  readonly actorsByHandle: ReadonlyMap<string, ActorDto>;
  /** The comment a tapped notification is about: its thread shows even when resolved since. */
  readonly landingComment?: number | undefined;
  readonly fallbackOpenCount: number;
  readonly loading: boolean;
  readonly loadError: Error | null;
  readonly visible: boolean;
  onCollapse(): void;
  readonly commentBoxRef: RefObject<HTMLTextAreaElement | null>;
  /** Live text selected inside `.doc-prose`. */
  readonly liveQuote: QuoteCheck | undefined;
  /** The Doc's unsent new comment, shared with the popup beside a selection. */
  readonly newComment: DocCommentDraftState;
  /** While the text is being edited, drafts are published by saving it. */
  readonly editing: boolean;
  readonly highlightedCommentNumber?: number | undefined;
  /** The comment opened from its mark in the text. */
  readonly activeCommentNumber?: number | undefined;
  onJumpToQuote(start: number, end: number): void;
  onJumpToSection(slug: string): void;
}

function Comments({
  docRef,
  outline,
  comments,
  actorsByHandle,
  fallbackOpenCount,
  loading,
  loadError,
  visible,
  onCollapse,
  commentBoxRef,
  liveQuote,
  newComment,
  editing,
  highlightedCommentNumber,
  activeCommentNumber,
  landingComment,
  onJumpToQuote,
  onJumpToSection,
}: CommentsProps) {
  const { api, refreshAfterMutation } = useSession();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [resolvedChoice, setShowResolved] = useState<boolean>();
  const refresh = (): Promise<void> => refreshAfterMutation(queryPrefix("docs"));

  const threads = threadsOf(comments);
  const open = threads.filter((thread) => thread.root.state === "published" && thread.root.resolved === null);
  const replies = useDocReplies(docRef);
  // Keep the same keyed card in place while someone types, even after the last open thread is resolved.
  const visibleThreads = threads.filter(({ root }) => root.state === "published" && (root.resolved === null || replies.writing(root.number)));
  const resolved = threads.filter(({ root }) => root.resolved !== null && !replies.writing(root.number));
  // Shown in the same render as the comments, so the page can scroll to it (pendingCommentScrollRef).
  const showResolved = resolvedChoice ?? (landingComment !== undefined && resolved.some((thread) => holdsComment(thread, landingComment)));
  const draftThreads = threads.filter((thread) => thread.root.state === "draft");
  const drafts = draftsOf(comments).length;

  const act = (work: Promise<unknown>, onReplied?: () => void): void => {
    setBusy(true);
    setError(undefined);
    work
      .then(() => {
        onReplied?.();
        return refresh();
      })
      .catch((failure: unknown) => setError(onReplied === undefined ? messageOf(failure) : commentFailure(failure, refresh)))
      .finally(() => setBusy(false));
  };

  const offer = liveQuote === undefined ? undefined : docSelectionOffer(liveQuote, newComment.draft);
  const kept = newComment.draft;

  const renderThread = (thread: Thread) => (
    <ThreadView
      key={thread.root.number}
      docRef={docRef}
      thread={thread}
      reply={replies.forThread(thread.root.number)}
      actorsByHandle={actorsByHandle}
      outline={outline}
      busy={busy}
      editing={editing}
      highlighted={highlightedCommentNumber === thread.root.number}
      active={activeCommentNumber !== undefined && holdsComment(thread, activeCommentNumber)}
      onJumpToQuote={onJumpToQuote}
      onJumpToSection={onJumpToSection}
      act={act}
    />
  );

  const displayedOpenCount = loading ? fallbackOpenCount : open.length;

  return (
    <aside
      id={DOC_COMMENTS_ID}
      aria-label="Comments"
      hidden={!visible}
      className={`${visible ? "flex" : "hidden"} ${BOTTOM_SHEET} min-h-0 shrink-0 flex-col max-md:absolute max-md:inset-x-0 max-md:bottom-0 max-md:z-30 max-md:h-[67%] md:border-t md:border-hairline md:max-[72rem]:h-[42%] md:overflow-y-auto md:bg-ink-100/60 min-[72rem]:w-80 min-[72rem]:border-t-0 min-[72rem]:border-l dark:md:bg-ink-950/40`}
    >
      <div className="flex items-center justify-between gap-2 px-3 pt-2.5 pb-2">
        <h2 className="text-sm font-semibold">
          Comments <span className="ml-1 text-xs font-normal text-ink-500 tabular-nums dark:text-ink-400">{displayedOpenCount} open</span>
        </h2>
        <button
          type="button"
          aria-label="Hide comments"
          title="Hide comments"
          onClick={onCollapse}
          className={`${ICON_BUTTON} -mr-1`}
        >
          <Icon name="next" className="size-4 max-[72rem]:rotate-90" />
        </button>
      </div>
      <div className="min-h-8 flex-1 space-y-2.5 overflow-y-auto overscroll-contain px-3 pb-3 max-md:min-h-24">
        {drafts > 0 && (
          <div className={`${NOTICE} flex items-center gap-2 px-2.5 py-1.5 text-xs`}>
            <span className="flex-1">
              {drafts} draft {drafts === 1 ? "comment" : "comments"}, seen only by you.{editing ? " Saving the text publishes them." : ""}
            </span>
            {!editing && (
              <button type="button" className={`${OUTLINE_BUTTON} px-2.5 py-1 text-xs`} disabled={busy} onClick={() => act(api.publishReview(docRef))}>
                Publish
              </button>
            )}
          </div>
        )}
        {[...draftThreads, ...visibleThreads].map(renderThread)}
        {loading ? (
          <p className="text-sm text-ink-500 dark:text-ink-400">Loading comments…</p>
        ) : loadError !== null ? (
          <p role="alert" className={`${ALERT} text-xs`}>
            {messageOf(loadError)}
          </p>
        ) : (
          visibleThreads.length === 0 && drafts === 0 && <p className="text-sm text-ink-500">No open comments.</p>
        )}
        {resolved.length > 0 && (
          <button type="button" className={QUIET_BUTTON} onClick={() => setShowResolved(!showResolved)}>
            {showResolved ? "Hide" : "Show"} {resolved.length} resolved
          </button>
        )}
        {showResolved && resolved.map(renderThread)}
      </div>
      {error !== undefined && (
        <p role="alert" className={`${ALERT} mx-3 mb-2 text-xs`}>
          {error}
        </p>
      )}
      <DocCommentComposer
        docRef={docRef}
        outline={outline}
        state={newComment}
        variant="pane"
        fieldRef={commentBoxRef}
        header={
          offer?.kind === "invalid" ? (
            <span className="min-w-0 flex-1 truncate text-amber-800 dark:text-amber-300" title={offer.reason}>
              {offer.reason}
            </span>
          ) : offer !== undefined && offer.quote !== kept?.quote ? (
            <button
              type="button"
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => {
                newComment.update({ quote: offer.quote });
                window.getSelection()?.removeAllRanges();
                commentBoxRef.current?.focus({ preventScroll: true });
              }}
              className={CHIP_BUTTON}
            >
              {offer.kind === "move" ? "Move comment here" : "Quote selection"}
            </button>
          ) : kept?.quote !== undefined ? (
            <span className="font-medium text-ink-700 dark:text-ink-200">Quoting selection</span>
          ) : (
            <span className="text-ink-400 dark:text-ink-500">Whole Doc · select text to quote</span>
          )
        }
      />
    </aside>
  );
}

interface ThreadViewProps {
  readonly reply: ReturnType<DocReplies["forThread"]>;
  readonly docRef: string;
  readonly thread: Thread;
  readonly actorsByHandle: ReadonlyMap<string, ActorDto>;
  readonly outline: DocOutline;
  readonly busy: boolean;
  readonly editing: boolean;
  readonly highlighted: boolean;
  readonly active: boolean;
  onJumpToQuote(start: number, end: number): void;
  onJumpToSection(slug: string): void;
  act(work: Promise<unknown>, onReplied?: () => void): void;
}

function ThreadView({
  reply,
  docRef,
  thread,
  actorsByHandle,
  outline,
  busy,
  editing,
  highlighted,
  active,
  onJumpToQuote,
  onJumpToSection,
  act,
}: ThreadViewProps) {
  const { api } = useSession();
  const { root, replies } = thread;
  const anchor = root.anchor;
  const isResolved = root.resolved !== null;
  const isDraftThread = root.state === "draft";
  const resolvedAnchor = useMemo(
    () => (anchor === null ? null : resolveCommentAnchor(anchor, outline)),
    [anchor, outline],
  );

  const cardSurface = isDraftThread
    ? "border-dashed border-amber-800 bg-amber-50/40 dark:border-amber-300 dark:bg-amber-950/20"
    : isResolved
      ? "border-hairline bg-ink-50/65 opacity-80 dark:bg-ink-900/55"
      : active
        ? "border-line bg-ink-100 dark:bg-ink-800"
        : "border-line bg-paper";

  return (
    <article
      id={`doc-comment-${root.number}`}
      aria-label={`Comment ${root.number}`}
      data-doc-highlighted={highlighted ? "true" : undefined}
      className={`scroll-mt-4 border p-3 ${cardSurface}`}
    >
      {anchor !== null && resolvedAnchor !== null && (
        <div className="mb-2 border-l-2 border-ink-300 px-2 py-0.5 text-xs break-words text-ink-600 dark:border-ink-600 dark:text-ink-300">
          {!editing && resolvedAnchor.kind === "quote" ? (
            <button
              type="button"
              onClick={() => onJumpToQuote(resolvedAnchor.start, resolvedAnchor.end)}
              title="Jump to quoted passage in Doc"
              className="group block w-full text-left"
            >
              {resolvedAnchor.sectionLabel !== null && (
                <span className="mb-0.5 block truncate font-medium text-ink-700 group-hover:text-ink-950 dark:text-ink-200 dark:group-hover:text-white">
                  § {resolvedAnchor.sectionLabel}
                </span>
              )}
              <span className="block max-h-40 overflow-y-auto whitespace-pre-wrap group-hover:text-ink-900 dark:group-hover:text-ink-100">
                {outline.text.excerpt(resolvedAnchor.start, anchor.quote)}
              </span>
            </button>
          ) : (
            <>
              {resolvedAnchor.sectionLabel !== null &&
                (!editing && resolvedAnchor.kind === "section" ? (
                  <button
                    type="button"
                    onClick={() => onJumpToSection(resolvedAnchor.headingSlug)}
                    title="Jump to section in Doc"
                    className="mb-0.5 block max-w-full truncate text-left font-medium text-ink-700 underline decoration-signal-400 underline-offset-2 hover:text-ink-950 dark:text-ink-200 dark:hover:text-white"
                  >
                    § {resolvedAnchor.sectionLabel}
                  </button>
                ) : (
                  <span className="mb-0.5 block truncate font-medium text-ink-500 dark:text-ink-400">
                    § {resolvedAnchor.sectionLabel}
                  </span>
                ))}
              <span className="block max-h-40 overflow-y-auto whitespace-pre-wrap">
                {anchor.start === null ? anchor.quote : outline.text.excerpt(anchor.start, anchor.quote)}
              </span>
              {anchor.changed_in_version !== null && (
                <DocCommentChange docRef={docRef} number={root.number} version={anchor.changed_in_version} />
              )}
            </>
          )}
        </div>
      )}
      {[root, ...replies].map((comment) => {
        const actor = actorsByHandle.get(comment.author);
        return (
          <div
            key={comment.number}
            // The thread's card carries its first comment's number; a reply carries its own, so a link to it lands there.
            id={comment.reply_to === null ? undefined : `doc-comment-${comment.number}`}
            className={comment.reply_to === null ? "" : "mt-2.5 border-t border-hairline pt-2"}
          >
            <div className="flex flex-wrap items-center gap-1.5 text-xs text-ink-500 dark:text-ink-400">
              <Who handle={comment.author} className="min-w-0 font-medium break-words text-ink-900 dark:text-ink-100" />
              {actor?.kind === "agent" && <AgentTag />}
              <time dateTime={comment.created_at}>{formatTime(comment.created_at)}</time>
              {comment.state === "draft" && <span className={`${CHIP} ${TONE.amber}`}>draft</span>}
              <span className="ml-auto font-mono text-[11px] text-ink-400 tabular-nums">[{comment.number}]</span>
            </div>
            <div className="mt-1 text-sm">
              <Markdown text={comment.body} />
            </div>
          </div>
        );
      })}
      {root.state === "published" && (
        <div className="mt-2 flex flex-wrap items-center gap-1">
          {!reply.writing ? (
            <>
              <button type="button" className={`${QUIET_BUTTON} px-2 py-1 text-xs`} onClick={reply.start}>
                Reply
              </button>
              <button
                type="button"
                className={`${QUIET_BUTTON} px-2 py-1 text-xs`}
                disabled={busy}
                onClick={() => act(api.resolveComment(docRef, root.number, !isResolved))}
              >
                {isResolved ? `Reopen (resolved by @${root.resolved?.by ?? ""})` : "Resolve"}
              </button>
            </>
          ) : (
            <ReplyForm
              docRef={docRef}
              reply={reply.text}
              autoFocus={reply.autoFocus}
              setReply={reply.edit}
              busy={busy}
              label={`Reply to comment ${root.number}`}
              onCancel={reply.finish}
              onSubmit={() => act(api.comment(docRef, { body: reply.text.trim(), reply_to: root.number }), reply.finish)}
            />
          )}
        </div>
      )}
    </article>
  );
}

interface ReplyFormProps {
  readonly autoFocus: boolean;
  readonly docRef: string;
  readonly reply: string;
  setReply(reply: string): void;
  readonly busy: boolean;
  readonly label: string;
  onCancel(): void;
  onSubmit(): void;
}

function ReplyForm({ docRef, autoFocus, reply, setReply, busy, label, onCancel, onSubmit }: ReplyFormProps) {
  const box = useRef<HTMLInputElement>(null);
  const mentions = useMentions(docRef, box, reply, setReply, busy);
  useEscapeLayer(!busy && reply === "", onCancel, "overlay");

  return (
    <form
      className="relative flex w-full items-center gap-1"
      onSubmit={(event) => {
        event.preventDefault();
        if (reply.trim() !== "") onSubmit();
      }}
    >
      {mentions.list}
      <input
        {...mentions.fieldProps}
        ref={box}
        aria-label={label}
        autoFocus={autoFocus}
        readOnly={busy}
        className={`${FIELD} flex-1`}
        value={reply}
        onChange={(event) => {
          setReply(event.target.value);
          mentions.onChange(event);
        }}
        onKeyDown={(event) => {
          if (mentions.onKeyDown(event)) return;
          if (isCommentSubmitChord(event, mentions.isComposingKey(event))) {
            event.preventDefault();
            if (!event.repeat && !busy && reply.trim() !== "") onSubmit();
          }
        }}
      />
      <button type="submit" className={OUTLINE_BUTTON} disabled={busy || reply.trim() === ""}>
        Send
      </button>
      <button
        type="button"
        aria-label="Cancel reply"
        title="Cancel reply"
        disabled={busy}
        onClick={onCancel}
        className={ICON_BUTTON}
      >
        <Icon name="close" className="size-3.5" />
      </button>
    </form>
  );
}
