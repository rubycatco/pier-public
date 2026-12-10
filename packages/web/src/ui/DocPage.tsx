import { useQueryClient } from "@tanstack/react-query";
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type FormEvent,
  type RefObject,
} from "react";

import {
  MAX_DOC_COMMENT_LENGTH,
  type ActorDto,
  type DocBlockDto,
  type DocCommentDto,
  type DocConflictDetails,
  type DocContentResponse,
  type DocDto,
} from "@pier/shared/protocol";

import { ApiError } from "../api/client.ts";
import type { DocEditDraft } from "../docs/docEditDrafts.ts";
import {
  checkQuote,
  describeDocCommentsToggle,
  docCommentsPaneStore,
  docContributors,
  draftsOf,
  formatDocContributorsLabel,
  formatDocPrintColophon,
  hasUnsavedDocDraft,
  isCommentSubmitChord,
  resolutionsFor,
  shouldShowMastheadTitle,
  threadsOf,
  withChoices,
  type ConflictChoice,
  type DocCommentsBadgeTone,
  type Thread,
} from "../docs/docPage.ts";
import {
  activeTocSlugFromTops,
  createDocReadingScope,
  extractDocOutline,
  findHeadingForSectionParam,
  resolveCommentAnchor,
  type DocHeading,
  type DocOutline,
  type DocTocItem,
  type OpenAnchoredComment,
} from "../docs/toc.ts";
import { Markdown, type DocReadingOptions } from "../messages/Markdown.tsx";
import { DOCS_HASH, hashForDoc, hashForTarget, navigateHash } from "../routes.ts";
import { channelBareName } from "../sidebar.ts";
import { AttachButton, useAttach } from "./Attachments.tsx";
import {
  AgentTag,
  ALERT,
  Avatar,
  BackLink,
  ChannelIcon,
  CHIP,
  DANGER_BUTTON,
  FIELD,
  formatTime,
  HEADER,
  Icon,
  ICON_BUTTON,
  ICON_BUTTON_SM,
  OUTLINE_BUTTON,
  PinIcon,
  PRESSED_BUTTON,
  PRIMARY_BUTTON,
  QUIET_BUTTON,
  REF,
  TONE,
} from "./bits.tsx";
import { DocPublicPreview } from "./DocPublicPreview.tsx";
import { useEscapeLayer } from "./KeyboardShortcuts.tsx";
import { MoreMenu, reportFailure, type MenuAction } from "./kit.tsx";
import { useMentions } from "./Mentions.tsx";
import {
  messageOf,
  useActors,
  useDoc,
  useDocComments,
  useDocPins,
  useDocSideCommentsLayout,
  usePageVisible,
  useSession,
} from "./session.ts";

// CodeMirror is most of the page's code: fetched the first time someone edits.
const DocEditor = lazy(async () => ({ default: (await import("./DocEditor.tsx")).DocEditor }));

const STATUS_TONE = { working: TONE.sea, settled: TONE.emerald, archived: TONE.neutral } as const;

const DOC_COMMENTS_ID = "doc-comments";

const COMMENTS_BADGE_CLASS: Readonly<Record<DocCommentsBadgeTone, string>> = {
  signal: "bg-signal-600 text-white dark:bg-signal-500",
  amber: "bg-amber-500 text-white",
  neutral: "bg-ink-200/90 text-ink-700 dark:bg-ink-700 dark:text-ink-100",
};

const subscribeDocCommentsCollapsed = (listener: () => void): (() => void) => docCommentsPaneStore.subscribe(listener);
const getDocCommentsCollapsed = (): boolean => docCommentsPaneStore.isCollapsed();

interface ActiveHighlight {
  readonly blockId?: string | undefined;
  readonly headingSlug?: string | undefined;
  readonly commentNumber?: number | undefined;
}

interface ActiveEditingSession {
  readonly base: number;
  readonly initial: string;
  /** The published `content` of `base` when known; `undefined` when resuming a draft from an older Doc version. */
  readonly baseline: string | undefined;
  /** Stored draft snapshot resumed into this editor mount, if any. */
  readonly restoredDraft: DocEditDraft | undefined;
}

/** A Doc: its text or the editor, its Table of Contents, and its comments beside it. Mount it with the reference as its key. */
export function DocPage({ docRef, section }: { readonly docRef: string; readonly section?: string | undefined }) {
  const { api, docDrafts, me } = useSession();
  const { isDocPinned, togglePin } = useDocPins();
  const actors = useActors().data?.actors;
  const actorsByHandle = useMemo(
    () => new Map((actors ?? []).map((actor) => [actor.handle, actor])),
    [actors],
  );
  const draftRevision = useSyncExternalStore(docDrafts.subscribe, docDrafts.getRevision);
  const queries = useQueryClient();
  const [editing, setEditing] = useState<ActiveEditingSession | undefined>();
  const [previewOpen, setPreviewOpen] = useState(false);
  const pageVisible = usePageVisible();
  const commentsCollapsed = useSyncExternalStore(subscribeDocCommentsCollapsed, getDocCommentsCollapsed);
  const sideCommentsLayout = useDocSideCommentsLayout();
  const commentsCollapsedOnWide = sideCommentsLayout && commentsCollapsed;
  const commentsVisible = !commentsCollapsedOnWide;

  const doc = useDoc(docRef);
  const readingShownOnScreen = pageVisible && !previewOpen && editing === undefined && doc.data !== undefined;
  const shownDoc = readingShownOnScreen ? doc.data.doc : undefined;
  const commentsShownOnScreen = readingShownOnScreen && commentsVisible;
  const comments = useDocComments(docRef, {
    peek: !commentsShownOnScreen,
    seenVersion: shownDoc?.version,
    seenStatus: shownDoc?.status,
  });

  const shownPublishedCommentSeq = useMemo(() => {
    if (!commentsShownOnScreen || comments.data === undefined) return null;
    if (typeof comments.data.comment_seq === "number") return comments.data.comment_seq;
    return 0;
  }, [commentsShownOnScreen, comments.data]);

  const lastConfirmedReadRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (me.kind !== "human" || shownDoc === undefined) return;
    if (commentsShownOnScreen && (comments.data === undefined || comments.isFetching)) return;
    const key = `${shownDoc.ref}:${shownDoc.version}:${shownDoc.status}:${shownPublishedCommentSeq ?? "collapsed"}`;
    if (lastConfirmedReadRef.current === key) return;
    lastConfirmedReadRef.current = key;
    let cancelled = false;
    void api
      .markDocRead(shownDoc.ref, {
        version: shownDoc.version,
        status: shownDoc.status,
        comment_seq: shownPublishedCommentSeq,
      })
      .then(
        (response) => {
          if (!cancelled && response.advanced !== false) void queries.invalidateQueries({ queryKey: ["inbox"] });
        },
        () => {
          if (lastConfirmedReadRef.current === key) lastConfirmedReadRef.current = undefined;
        },
      );
    return () => {
      cancelled = true;
    };
  }, [
    api,
    comments.data,
    comments.isFetching,
    commentsShownOnScreen,
    me.kind,
    queries,
    shownDoc,
    shownPublishedCommentSeq,
  ]);

  const [liveSelected, setLiveSelected] = useState("");
  const [attachedQuote, setAttachedQuote] = useState<string | undefined>(undefined);
  const [selectionHintDismissed, setSelectionHintDismissed] = useState(false);
  const [activeSlug, setActiveSlug] = useState<string | undefined>(undefined);
  const [topTocOpen, setTopTocOpen] = useState(false);
  const [copiedSlug, setCopiedSlug] = useState<string | undefined>(undefined);
  const [highlight, setHighlight] = useState<ActiveHighlight | undefined>(undefined);

  const previewButtonRef = useRef<HTMLButtonElement>(null);
  const commentsButtonRef = useRef<HTMLButtonElement>(null);
  const mobileMoreButtonRef = useRef<HTMLButtonElement>(null);
  const commentBoxRef = useRef<HTMLTextAreaElement>(null);
  const pendingFocusPreviewRef = useRef(false);
  const pendingFocusCommentsRef = useRef(false);
  const pendingFocusNewCommentRef = useRef(false);
  const pendingCommentScrollRef = useRef<number | undefined>(undefined);
  const scrollWrapRef = useRef<HTMLDivElement>(null);
  const articleRef = useRef<HTMLElement>(null);
  const proseRef = useRef<HTMLDivElement>(null);
  const appliedRouteSectionRef = useRef<string | undefined>(undefined);
  const pinnedSlugRef = useRef<string | undefined>(undefined);
  const programmaticScrollUntilRef = useRef(0);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const closePublicPreview = useCallback(() => {
    pendingFocusPreviewRef.current = true;
    setPreviewOpen(false);
  }, []);

  const closeTopToc = useCallback(() => setTopTocOpen(false), []);

  const toggleCommentsPane = useCallback(() => {
    setTopTocOpen(false);
    docCommentsPaneStore.toggle();
  }, []);

  const collapseCommentsFromPane = useCallback(() => {
    pendingFocusCommentsRef.current = true;
    setTopTocOpen(false);
    docCommentsPaneStore.setCollapsed(true);
  }, []);

  useEscapeLayer(doc.data !== undefined && topTocOpen && !previewOpen && editing === undefined, closeTopToc, "overlay");
  useEscapeLayer(doc.data !== undefined && previewOpen && editing === undefined, closePublicPreview, "pane");

  useEffect(
    () => () => {
      clearTimeout(copyTimerRef.current);
      clearTimeout(highlightTimerRef.current);
    },
    [],
  );

  const syncProseSelection = useCallback(() => {
    const prose = proseRef.current;
    const sel = typeof window === "undefined" ? null : window.getSelection();
    if (prose === null || sel === null || sel.isCollapsed || sel.rangeCount === 0) {
      setLiveSelected((prev) => (prev === "" ? prev : ""));
      return;
    }
    const range = sel.getRangeAt(0);
    if (!prose.contains(range.commonAncestorContainer)) {
      setLiveSelected((prev) => (prev === "" ? prev : ""));
      return;
    }
    const next = sel.toString();
    setLiveSelected((prev) => {
      if (prev !== next && next.trim() !== "") {
        setSelectionHintDismissed(false);
      }
      return next;
    });
  }, []);

  useEffect(() => {
    if (editing !== undefined || previewOpen || doc.data === undefined) {
      setLiveSelected("");
      return;
    }
    document.addEventListener("selectionchange", syncProseSelection);
    return () => {
      document.removeEventListener("selectionchange", syncProseSelection);
    };
  }, [doc.data, editing, previewOpen, syncProseSelection]);

  useLayoutEffect(() => {
    if (previewOpen || !pendingFocusPreviewRef.current) return;
    pendingFocusPreviewRef.current = false;
    const target =
      previewButtonRef.current !== null && previewButtonRef.current.offsetParent !== null
        ? previewButtonRef.current
        : mobileMoreButtonRef.current;
    target?.focus({ preventScroll: true });
  }, [previewOpen, doc.data]);

  useLayoutEffect(() => {
    if (!commentsCollapsedOnWide || !pendingFocusCommentsRef.current) return;
    pendingFocusCommentsRef.current = false;
    if (commentsButtonRef.current !== null && commentsButtonRef.current.offsetParent !== null) {
      commentsButtonRef.current.focus({ preventScroll: true });
    }
  }, [commentsCollapsedOnWide]);

  useLayoutEffect(() => {
    if (!pendingFocusNewCommentRef.current || commentsCollapsedOnWide) return;
    const box = commentBoxRef.current;
    if (box === null) return;
    pendingFocusNewCommentRef.current = false;
    box.scrollIntoView({ block: "nearest" });
    box.focus({ preventScroll: true });
  }, [commentsCollapsedOnWide, attachedQuote]);

  useLayoutEffect(() => {
    const targetNumber = pendingCommentScrollRef.current;
    if (targetNumber === undefined || commentsCollapsedOnWide || comments.data === undefined) return;
    const card = document.getElementById(`doc-comment-${targetNumber}`);
    if (card === null) return;
    pendingCommentScrollRef.current = undefined;
    card.scrollIntoView({ block: "nearest" });
  }, [commentsCollapsedOnWide, comments.data]);

  const content = doc.data?.content ?? "";
  const all = comments.data?.comments ?? [];
  const outline = useMemo(() => extractDocOutline(content), [content]);
  const openAnchoredComments = useMemo<readonly OpenAnchoredComment[]>(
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
  );
  const readingScope = useMemo(
    () => createDocReadingScope(outline, openAnchoredComments),
    [outline, openAnchoredComments],
  );

  const flashHighlight = useCallback((next: ActiveHighlight) => {
    setHighlight(next);
    clearTimeout(highlightTimerRef.current);
    highlightTimerRef.current = setTimeout(() => setHighlight(undefined), 2_200);
  }, []);

  const scrollTargetIntoReadingView = useCallback((element: HTMLElement, mode: "start" | "center") => {
    const wrap = scrollWrapRef.current;
    const article = articleRef.current;
    if (wrap === null || article === null) return;
    const articleOverflow = getComputedStyle(article).overflowY;
    const articleScrolls = articleOverflow === "auto" || articleOverflow === "scroll";
    const scroller = articleScrolls ? article : wrap;
    const scrollerRect = scroller.getBoundingClientRect();
    const elementRect = element.getBoundingClientRect();
    const topTocEl = wrap.querySelector<HTMLElement>(".doc-toc-top");
    const topTocOffset =
      !articleScrolls && topTocEl !== null && getComputedStyle(topTocEl).display !== "none"
        ? topTocEl.getBoundingClientRect().height
        : 0;
    const delta =
      mode === "center"
        ? elementRect.top - scrollerRect.top - Math.max(24, (scrollerRect.height - elementRect.height) / 2)
        : elementRect.top - (scrollerRect.top + topTocOffset) - 16;
    scroller.scrollTop = Math.max(0, scroller.scrollTop + delta);
  }, []);

  const jumpToHeadingSlug = useCallback(
    (slug: string, options: { readonly updateUrl?: boolean; readonly highlight?: boolean } = {}) => {
      const target = findHeadingForSectionParam(outline.headings, slug);
      if (target === undefined) return;
      const element = document.getElementById(target.domId);
      if (element === null) return;
      pinnedSlugRef.current = target.slug;
      programmaticScrollUntilRef.current = Date.now() + 300;
      setActiveSlug(target.slug);
      setTopTocOpen(false);
      scrollTargetIntoReadingView(element, "start");
      if (options.updateUrl === true) {
        const ref = (doc.data?.doc.ref ?? docRef).toUpperCase();
        appliedRouteSectionRef.current = `${ref}:${target.slug}`;
        navigateHash(hashForDoc(ref, target.slug), "replace");
      }
      if (options.highlight === true) {
        flashHighlight({ headingSlug: target.slug });
      }
    },
    [doc.data?.doc.ref, docRef, flashHighlight, outline.headings, scrollTargetIntoReadingView],
  );

  // Scroll to `?section=` on initial Doc load, reload, or incoming thread navigation without re-yanking on background refetches.
  useLayoutEffect(() => {
    if (doc.data === undefined || editing !== undefined || previewOpen) return;
    const key = `${doc.data.doc.ref}:${section ?? ""}`;
    if (appliedRouteSectionRef.current === key) return;
    if (section === undefined) {
      appliedRouteSectionRef.current = key;
      return;
    }
    const target = findHeadingForSectionParam(outline.headings, section);
    if (target === undefined) {
      appliedRouteSectionRef.current = key;
      return;
    }
    const apply = (): boolean => {
      const element = document.getElementById(target.domId);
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
  }, [doc.data, editing, previewOpen, scrollTargetIntoReadingView, section, outline.headings]);

  // Passive scroll-spy: updates ToC highlight without touching browser history or location.hash.
  useEffect(() => {
    const wrap = scrollWrapRef.current;
    if (wrap === null || editing !== undefined || previewOpen || !outline.showToc) return;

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
        const element = document.getElementById(item.domId);
        return element === null ? [] : [{ slug: item.slug, top: element.getBoundingClientRect().top - visibleTop }];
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
  }, [commentsCollapsedOnWide, doc.data?.doc.id, editing, previewOpen, outline]);

  const onCopySectionLink = useCallback(
    (heading: DocHeading) => {
      const ref = (doc.data?.doc.ref ?? docRef).toUpperCase();
      const hash = hashForDoc(ref, heading.slug);
      const fullUrl = `${window.location.origin}${window.location.pathname}${hash}`;
      appliedRouteSectionRef.current = `${ref}:${heading.slug}`;
      navigateHash(hash, "replace");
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
    [doc.data?.doc.ref, docRef],
  );

  const onSelectCommentBadge = useCallback(
    (commentNumber: number) => {
      flashHighlight({ commentNumber });
      if (commentsCollapsedOnWide) {
        pendingCommentScrollRef.current = commentNumber;
        setTopTocOpen(false);
        docCommentsPaneStore.setCollapsed(false);
        return;
      }
      const card = document.getElementById(`doc-comment-${commentNumber}`);
      if (card === null) return;
      card.scrollIntoView({ block: "nearest" });
    },
    [commentsCollapsedOnWide, flashHighlight],
  );

  const onJumpToQuote = useCallback(
    (start: number, end: number) => {
      const blockId = readingScope.findBlockId(start, end);
      if (blockId === undefined) return;
      const target = articleRef.current?.querySelector<HTMLElement>(`[data-doc-block="${blockId}"]`);
      if (target === null || target === undefined) return;
      scrollTargetIntoReadingView(target, "center");
      flashHighlight({ blockId });
    },
    [flashHighlight, readingScope, scrollTargetIntoReadingView],
  );

  const onQuoteAndComment = useCallback(
    (quoteText: string) => {
      setAttachedQuote(quoteText);
      setLiveSelected("");
      if (typeof window !== "undefined") {
        window.getSelection()?.removeAllRanges();
      }
      pendingFocusNewCommentRef.current = true;
      if (commentsCollapsedOnWide) {
        setTopTocOpen(false);
        docCommentsPaneStore.setCollapsed(false);
      } else if (commentBoxRef.current !== null) {
        commentBoxRef.current.scrollIntoView({ block: "nearest" });
        commentBoxRef.current.focus({ preventScroll: true });
        pendingFocusNewCommentRef.current = false;
      }
    },
    [commentsCollapsedOnWide],
  );

  const docReading = useMemo<DocReadingOptions>(
    () => ({
      scope: readingScope,
      omittedLeadingH1Slug: outline.omittedLeadingH1Slug,
      copiedSlug,
      highlightedBlockId: highlight?.blockId,
      highlightedHeadingSlug: highlight?.headingSlug,
      onCopySectionLink,
      onSelectComment: onSelectCommentBadge,
    }),
    [
      copiedSlug,
      highlight?.blockId,
      highlight?.headingSlug,
      onCopySectionLink,
      onSelectCommentBadge,
      outline.omittedLeadingH1Slug,
      readingScope,
    ],
  );

  const refresh = useCallback((): Promise<void> => queries.invalidateQueries({ queryKey: ["docs"] }), [queries]);
  const closeEditor = useCallback(() => setEditing(undefined), []);

  if (doc.data === undefined) {
    return (
      <div className="m-auto p-4 text-center">
        {doc.error === null ? (
          <p className="text-sm text-ink-500">Loading…</p>
        ) : (
          <p role="alert" className={ALERT}>
            {doc.error instanceof ApiError && doc.error.code === "DOC_NOT_FOUND" ? `There is no Doc ${docRef}, or you cannot see it.` : messageOf(doc.error)}
          </p>
        )}
      </div>
    );
  }

  const { doc: info, blocks } = doc.data;
  void draftRevision;
  const storedDraft = docDrafts.get(info.ref);
  const unsavedDraft = hasUnsavedDocDraft(storedDraft, info.version, content) ? storedDraft : undefined;

  const enterEditing = (): void => {
    setPreviewOpen(false);
    setTopTocOpen(false);
    const saved = docDrafts.get(info.ref);
    if (saved !== undefined && saved.baseVersion === info.version && saved.content === content) {
      docDrafts.clear(info.ref, saved);
      setEditing({ base: info.version, initial: content, baseline: content, restoredDraft: undefined });
      return;
    }
    setEditing(
      saved === undefined
        ? { base: info.version, initial: content, baseline: content, restoredDraft: undefined }
        : {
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

  const canPin = info.status !== "archived";
  const pinned = canPin && isDocPinned(info);
  const handleTogglePin = (): void => {
    togglePin({ id: info.conversation_id, target: info.ref, kind: "doc" });
  };

  const mobileActions: MenuAction[] = [
    ...(canPin ? [{ label: pinned ? "Unpin" : "Pin", onSelect: handleTogglePin }] : []),
    { label: "Discussion", onSelect: () => navigateHash(hashForTarget(info.ref)) },
    ...(editing === undefined
      ? [
          {
            label: previewOpen ? "Close public preview" : "Public preview",
            onSelect: () => setPreviewOpen((open) => !open),
          },
          ...(info.status === "settled"
            ? [{ label: "Reopen", onSelect: () => setStatus("working") }]
            : info.status === "working"
              ? [{ label: "Settle", onSelect: () => setStatus("settled") }]
              : []),
        ]
      : []),
  ];

  const activeTocItem = outline.toc.find((item) => item.slug === activeSlug);
  const trimmedLiveSelected = liveSelected.trim();
  const liveQuoteCheck =
    editing === undefined && !previewOpen && trimmedLiveSelected !== "" && trimmedLiveSelected !== attachedQuote
      ? checkQuote(liveSelected, content)
      : undefined;
  const showSelectionBar =
    liveQuoteCheck !== undefined && (liveQuoteCheck.ok || !selectionHintDismissed);

  return (
    <>
      <header data-doc-toolbar className={HEADER}>
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <BackLink href={DOCS_HASH} label="Back to all Docs" always />
          <span className={REF}>{info.ref}</span>
          <h1 className="min-w-0 flex-1 truncate text-[15px] leading-snug font-semibold" title={info.title}>
            {info.title}
          </h1>
        </div>
        <div className="ml-auto flex shrink-0 items-center gap-1.5">
          {canPin && (
            <div className="hidden items-center sm:flex">
              <button
                type="button"
                aria-label={pinned ? `Unpin ${info.ref}` : `Pin ${info.ref}`}
                aria-pressed={pinned}
                onClick={handleTogglePin}
                className={pinned ? PRESSED_BUTTON : QUIET_BUTTON}
              >
                <PinIcon
                  pinned={pinned}
                  className={`size-3.5 ${pinned ? "text-signal-600 dark:text-signal-400" : "text-ink-400 dark:text-ink-500"}`}
                />
                <span>{pinned ? "Pinned" : "Pin"}</span>
              </button>
            </div>
          )}
          <MoreMenu
            triggerRef={mobileMoreButtonRef}
            label={`More actions for ${info.ref}`}
            align="end"
            triggerClassName="sm:hidden"
            actions={mobileActions}
          />
          {sideCommentsLayout && !(previewOpen && editing === undefined) && (
            <button
              ref={commentsButtonRef}
              type="button"
              aria-pressed={!commentsCollapsed}
              aria-controls={DOC_COMMENTS_ID}
              title={commentsToggle.title}
              onClick={toggleCommentsPane}
              className={`${!commentsCollapsed ? PRESSED_BUTTON : OUTLINE_BUTTON} shrink-0 max-md:hidden`}
            >
              <span>Comments</span>
              {commentsToggle.badge !== undefined && (
                <span
                  className={`inline-flex min-w-4 shrink-0 items-center justify-center rounded px-1 text-center text-[11px] leading-4 font-semibold tabular-nums ${COMMENTS_BADGE_CLASS[commentsToggle.badge.tone]}`}
                >
                  {commentsToggle.badge.text}
                  {commentsToggle.badge.srSuffix !== "" && (
                    <span className="sr-only">{commentsToggle.badge.srSuffix}</span>
                  )}
                </span>
              )}
            </button>
          )}
          {editing === undefined && (
            <button type="button" className={PRIMARY_BUTTON} onClick={enterEditing}>
              {unsavedDraft !== undefined && (
                <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-amber-400" />
              )}
              <span>Edit</span>
            </button>
          )}
        </div>
      </header>
      {previewOpen && editing === undefined ? (
        <DocPublicPreview doc={info} sourceContent={content} onClose={closePublicPreview} />
      ) : (
        /* Narrow, the text and the comments scroll as one column; wide, each pane scrolls on its own. */
        <div
          ref={scrollWrapRef}
          data-doc-scroll-wrap
          className="flex min-h-0 flex-1 flex-col overflow-y-auto md:flex-row md:overflow-hidden"
        >
          <div className="doc-reader relative flex min-w-0 flex-col md:min-h-0 md:flex-1">
            {editing === undefined ? (
              <>
                {outline.showToc && (
                  <DocTopToc
                    toc={outline.toc}
                    activeItem={activeTocItem}
                    open={topTocOpen}
                    onToggle={() => setTopTocOpen((now) => !now)}
                    onSelect={(slug) => jumpToHeadingSlug(slug, { updateUrl: true })}
                  />
                )}
                <div className="doc-reader-body flex min-w-0 flex-col md:min-h-0 md:flex-1">
                  {outline.showToc && (
                    <DocSideToc
                      toc={outline.toc}
                      activeSlug={activeSlug}
                      onSelect={(slug) => jumpToHeadingSlug(slug, { updateUrl: true })}
                    />
                  )}
                  <article
                    ref={articleRef}
                    data-doc-article
                    aria-label={`Text of ${info.ref}`}
                    className="px-4 py-6 md:min-h-0 md:flex-1 md:overflow-y-auto md:px-10 md:py-8"
                    onMouseUp={syncProseSelection}
                    onKeyUp={syncProseSelection}
                  >
                    <DocMasthead
                      info={info}
                      blocks={blocks}
                      actorsByHandle={actorsByHandle}
                      showTitle={shouldShowMastheadTitle(content, outline)}
                      unsavedDraft={unsavedDraft}
                      previewOpen={previewOpen}
                      previewButtonRef={previewButtonRef}
                      onResumeDraft={enterEditing}
                      onDiscardDraft={() => {
                        if (unsavedDraft !== undefined) docDrafts.clear(info.ref, unsavedDraft);
                      }}
                      onOpenPreview={() => setPreviewOpen(true)}
                      onSetStatus={setStatus}
                    />
                    {content === "" ? (
                      <p className="text-sm text-ink-500">The Doc is empty. Edit it to write the first version.</p>
                    ) : (
                      <div ref={proseRef} className="doc-prose">
                        <Markdown text={content} breaks={false} docReading={docReading} />
                      </div>
                    )}
                    <footer data-doc-colophon className="doc-print-colophon">
                      {formatDocPrintColophon(info)}
                    </footer>
                  </article>
                </div>
                {showSelectionBar && liveQuoteCheck !== undefined && (
                  <div
                    role="region"
                    aria-label="Selection actions"
                    className="pointer-events-none sticky bottom-3 z-20 flex justify-center px-3 pb-2 md:absolute md:inset-x-0 md:bottom-3 md:pb-0"
                  >
                    {liveQuoteCheck.ok ? (
                      <div className="pointer-events-auto flex max-w-full items-center gap-2 rounded-lg border border-ink-200 bg-white/95 py-1 pr-1 pl-2.5 shadow-md backdrop-blur-xs dark:border-ink-700 dark:bg-ink-900/95">
                        <span className="max-w-52 truncate text-xs text-ink-600 sm:max-w-72 dark:text-ink-300">
                          “{liveQuoteCheck.quote}”
                        </span>
                        <button
                          type="button"
                          onMouseDown={(event) => event.preventDefault()}
                          onClick={() => onQuoteAndComment(liveQuoteCheck.quote)}
                          className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md bg-ink-900 px-2.5 text-xs font-medium text-white transition-colors hover:bg-ink-700 dark:bg-ink-100 dark:text-ink-900 dark:hover:bg-white"
                        >
                          Quote & comment
                        </button>
                      </div>
                    ) : (
                      <div className="pointer-events-auto flex max-w-md items-center gap-1.5 rounded-lg border border-amber-300/80 bg-amber-50/95 px-2.5 py-1.5 text-xs text-amber-950 shadow-sm backdrop-blur-xs dark:border-amber-500/40 dark:bg-amber-950/95 dark:text-amber-100">
                        <span className="min-w-0 flex-1 break-words">{liveQuoteCheck.reason}</span>
                        <button
                          type="button"
                          aria-label="Dismiss selection notice"
                          onMouseDown={(event) => event.preventDefault()}
                          onClick={() => setSelectionHintDismissed(true)}
                          className={`${ICON_BUTTON_SM} -my-0.5 -mr-1`}
                        >
                          <Icon name="close" className="size-3.5" />
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </>
            ) : (
              <Editing
                key={editing.base}
                doc={doc.data}
                base={editing.base}
                initial={editing.initial}
                baseline={editing.baseline}
                restoredDraft={editing.restoredDraft}
                drafts={drafts.length}
                onClose={closeEditor}
                onRefresh={refresh}
              />
            )}
          </div>
          <Comments
            docRef={info.ref}
            content={content}
            outline={outline}
            comments={all}
            actorsByHandle={actorsByHandle}
            fallbackOpenCount={info.open_comments}
            loading={comments.isPending}
            loadError={comments.data === undefined ? comments.error : null}
            visible={commentsVisible}
            collapsible={sideCommentsLayout}
            onCollapse={collapseCommentsFromPane}
            commentBoxRef={commentBoxRef}
            liveSelected={liveSelected}
            attachedQuote={attachedQuote}
            onAttachQuote={(quoteText) => {
              setAttachedQuote(quoteText);
              setLiveSelected("");
              if (typeof window !== "undefined") window.getSelection()?.removeAllRanges();
            }}
            onClearQuote={() => setAttachedQuote(undefined)}
            editing={editing !== undefined}
            highlightedCommentNumber={highlight?.commentNumber}
            onJumpToQuote={onJumpToQuote}
            onJumpToSection={(slug) => jumpToHeadingSlug(slug, { updateUrl: true, highlight: true })}
          />
        </div>
      )}
    </>
  );
}

function DocMasthead({
  info,
  blocks,
  actorsByHandle,
  showTitle,
  unsavedDraft,
  previewOpen,
  previewButtonRef,
  onResumeDraft,
  onDiscardDraft,
  onOpenPreview,
  onSetStatus,
}: {
  readonly info: DocDto;
  readonly blocks: readonly DocBlockDto[];
  readonly actorsByHandle: ReadonlyMap<string, ActorDto>;
  readonly showTitle: boolean;
  readonly unsavedDraft: DocEditDraft | undefined;
  readonly previewOpen: boolean;
  readonly previewButtonRef: RefObject<HTMLButtonElement | null>;
  onResumeDraft(): void;
  onDiscardDraft(): void;
  onOpenPreview(): void;
  onSetStatus(status: "settled" | "working"): void;
}) {
  const contributors = useMemo(() => docContributors(info.created_by, blocks), [blocks, info.created_by]);
  const contributorsLabel = useMemo(() => formatDocContributorsLabel(contributors), [contributors]);
  const shownAvatars = contributors.slice(0, 4);

  return (
    <div
      data-doc-masthead
      className="mb-6 max-w-[48rem] border-b border-ink-200/80 pb-4 font-sans dark:border-ink-800/90"
    >
      {unsavedDraft !== undefined && (
        <div
          data-doc-draft-banner
          className="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-300/85 bg-amber-50/85 px-3 py-2 text-xs text-amber-950 dark:border-amber-500/35 dark:bg-amber-950/40 dark:text-amber-100"
        >
          <span className="min-w-0 flex-1">
            {unsavedDraft.baseVersion < info.version
              ? `You have an unsaved edit draft from v${unsavedDraft.baseVersion} (Doc is now at v${info.version}).`
              : "You have an unsaved edit draft on this Doc."}
          </span>
          <span className="flex shrink-0 items-center gap-1.5">
            <button type="button" className={`${OUTLINE_BUTTON} px-2.5 py-1 text-xs`} onClick={onResumeDraft}>
              Resume draft
            </button>
            <button type="button" className={`${QUIET_BUTTON} px-2 py-1 text-xs`} onClick={onDiscardDraft}>
              Discard draft
            </button>
          </span>
        </div>
      )}

      {showTitle && (
        <p
          data-doc-masthead-title
          className="mb-3 font-serif text-[1.625rem] leading-tight font-semibold tracking-[-0.01em] break-words text-ink-950 sm:text-[1.75rem] dark:text-ink-50"
        >
          {info.title}
        </p>
      )}

      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1.5 text-xs text-ink-500 dark:text-ink-400">
          <span className={`${CHIP} ${STATUS_TONE[info.status]}`}>{info.status}</span>
          {info.status === "working" && info.settled_version !== null && (
            <span className="font-mono text-[11px] text-ink-400 tabular-nums dark:text-ink-500">
              settled v{info.settled_version}
            </span>
          )}
          {info.public_preview_active === true && <span className={`${CHIP} ${TONE.emerald}`}>public</span>}
          {info.home !== null ? (
            <a
              href={hashForTarget(info.home.target)}
              className="inline-flex max-w-48 min-w-0 items-center gap-0.5 font-medium text-ink-700 transition-colors hover:text-ink-950 dark:text-ink-300 dark:hover:text-white"
            >
              <ChannelIcon
                kind={info.home.kind === "private" ? "private" : "channel"}
                className="size-3 shrink-0 text-ink-400 dark:text-ink-500"
              />
              <span className="truncate">{channelBareName(info.home)}</span>
              {info.home.archived_at != null && (
                <span className="shrink-0 font-normal text-ink-400 dark:text-ink-500">(archived)</span>
              )}
              {info.home.kind === "private" && <span className="sr-only"> (private channel)</span>}
            </a>
          ) : (
            <span>Everyone</span>
          )}
          <span className="inline-flex items-center gap-1.5 font-mono text-[11px] tabular-nums">
            <span aria-hidden="true" className="font-sans text-ink-300 dark:text-ink-600">
              ·
            </span>
            <span>v{info.version}</span>
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span aria-hidden="true" className="text-ink-300 dark:text-ink-600">
              ·
            </span>
            <span>Updated {formatTime(info.updated_at)}</span>
          </span>
        </div>

        <div data-doc-masthead-actions className="hidden shrink-0 items-center gap-1 sm:flex">
          <a href={hashForTarget(info.ref)} className={`${QUIET_BUTTON} px-2 py-1 text-xs`}>
            Discussion
          </a>
          <button
            ref={previewButtonRef}
            type="button"
            className={`${previewOpen ? PRESSED_BUTTON : QUIET_BUTTON} px-2 py-1 text-xs`}
            onClick={onOpenPreview}
          >
            Public preview
          </button>
          {info.status === "settled" ? (
            <button type="button" className={`${QUIET_BUTTON} px-2 py-1 text-xs`} onClick={() => onSetStatus("working")}>
              Reopen
            </button>
          ) : (
            info.status === "working" && (
              <button
                type="button"
                className={`${QUIET_BUTTON} px-2 py-1 text-xs`}
                onClick={() => onSetStatus("settled")}
              >
                Settle
              </button>
            )
          )}
        </div>
      </div>

      {contributors.length > 0 && (
        <div
          title={contributorsLabel.title}
          className="mt-2 flex min-w-0 items-center gap-2 text-xs text-ink-600 dark:text-ink-300"
        >
          <span className="flex shrink-0 items-center gap-1">
            {shownAvatars.map((handle) => {
              const actor = actorsByHandle.get(handle);
              return (
                <Avatar
                  key={handle}
                  handle={handle}
                  agent={actor?.kind === "agent"}
                  size="tiny"
                  seed={actor?.avatar_seed}
                />
              );
            })}
          </span>
          <span className="min-w-0 truncate">{contributorsLabel.text}</span>
        </div>
      )}
    </div>
  );
}

const TOC_INDENT_CLASS: Readonly<Record<0 | 1 | 2, string>> = {
  0: "pl-2.5",
  1: "pl-5 text-[12.5px]",
  2: "pl-8 text-xs",
};

function DocTopToc({
  toc,
  activeItem,
  open,
  onToggle,
  onSelect,
}: {
  readonly toc: readonly DocTocItem[];
  readonly activeItem: DocTocItem | undefined;
  readonly open: boolean;
  onToggle(): void;
  onSelect(slug: string): void;
}) {
  return (
    <nav
      aria-label="Table of contents"
      className="doc-toc-top sticky top-0 z-20 shrink-0 border-b border-ink-200 bg-ink-50 dark:border-ink-800 dark:bg-ink-900"
    >
      <button
        type="button"
        aria-expanded={open}
        onClick={onToggle}
        className="flex h-8 w-full items-center gap-2 px-4 text-left text-xs font-medium text-ink-700 transition-colors hover:bg-ink-100/80 dark:text-ink-200 dark:hover:bg-ink-800/70"
      >
        <Icon name="toc" className="size-3.5 text-ink-400 dark:text-ink-500" />
        <span className="shrink-0 font-semibold text-ink-900 dark:text-ink-100">Contents</span>
        <span aria-hidden="true" className="text-ink-300 dark:text-ink-600">
          ·
        </span>
        <span className="min-w-0 flex-1 truncate text-ink-600 dark:text-ink-300">
          {activeItem !== undefined ? activeItem.text : `${toc.length} sections`}
        </span>
        <Icon
          name="chevronDown"
          className={`size-4 shrink-0 text-ink-400 transition-transform ${open ? "rotate-180" : ""}`}
        />
      </button>
      {open && (
        <ol className="max-h-[min(55vh,20rem)] space-y-0.5 overflow-y-auto border-t border-ink-200/80 bg-white px-2 py-2 shadow-sm dark:border-ink-800 dark:bg-ink-950">
          {toc.map((item) => {
            const active = activeItem?.slug === item.slug;
            return (
              <li key={item.slug}>
                <button
                  type="button"
                  aria-current={active ? "location" : undefined}
                  onClick={() => onSelect(item.slug)}
                  className={`flex w-full items-center rounded-r-md border-l-2 py-1 pr-2.5 text-left text-[13px] leading-snug transition-colors ${TOC_INDENT_CLASS[item.indent]} ${
                    active
                      ? "border-signal-500 bg-signal-50/70 font-semibold text-ink-950 dark:bg-ink-800/80 dark:text-white"
                      : "border-transparent text-ink-600 hover:bg-ink-100/70 hover:text-ink-900 dark:text-ink-300 dark:hover:bg-ink-800/60 dark:hover:text-white"
                  }`}
                >
                  <span className="min-w-0 flex-1 break-words">{item.text}</span>
                </button>
              </li>
            );
          })}
        </ol>
      )}
    </nav>
  );
}

function DocSideToc({
  toc,
  activeSlug,
  onSelect,
}: {
  readonly toc: readonly DocTocItem[];
  readonly activeSlug: string | undefined;
  onSelect(slug: string): void;
}) {
  return (
    <nav
      aria-label="Table of contents"
      className="doc-toc-side w-54 shrink-0 flex-col overflow-y-auto border-r border-ink-200/80 bg-ink-50/40 px-2.5 py-6 dark:border-ink-800 dark:bg-ink-950/30"
    >
      <p className="px-2.5 pb-2 font-mono text-[10.5px] font-medium tracking-[0.08em] text-ink-400 uppercase dark:text-ink-500">
        Contents
      </p>
      <ol className="space-y-0.5">
        {toc.map((item) => {
          const active = activeSlug === item.slug;
          return (
            <li key={item.slug}>
              <button
                type="button"
                aria-current={active ? "location" : undefined}
                onClick={() => onSelect(item.slug)}
                className={`flex w-full items-start rounded-r-md border-l-2 py-1 pr-2 text-left text-[13px] leading-snug transition-colors ${TOC_INDENT_CLASS[item.indent]} ${
                  active
                    ? "border-signal-500 bg-signal-50/70 font-semibold text-ink-950 dark:bg-ink-800/80 dark:text-white"
                    : "border-transparent text-ink-600 hover:bg-ink-100/70 hover:text-ink-900 dark:text-ink-400 dark:hover:bg-ink-800/50 dark:hover:text-ink-100"
                }`}
              >
                <span className="min-w-0 flex-1 break-words">{item.text}</span>
              </button>
            </li>
          );
        })}
      </ol>
    </nav>
  );
}

type Refusal =
  | { readonly kind: "conflict"; readonly details: DocConflictDetails }
  | { readonly kind: "settled"; readonly message: string }
  | { readonly kind: "other"; readonly message: string };

interface EditingProps {
  readonly doc: DocContentResponse;
  /** The version the editor started from. */
  readonly base: number;
  readonly initial: string;
  /** The published text of `base` when known; `undefined` when resuming an older version's draft. */
  readonly baseline: string | undefined;
  readonly restoredDraft: DocEditDraft | undefined;
  /** How many draft comments of the user's are saved with the text. */
  readonly drafts: number;
  onClose(): void;
  onRefresh(): Promise<void>;
}

/** The editor, and what came of saving: the server merges what others changed meanwhile, or says where it could not. */
function Editing({ doc, base, initial, baseline, restoredDraft, drafts, onClose, onRefresh }: EditingProps) {
  const { api, docDrafts } = useSession();
  const text = useRef(initial);
  const lastRecorded = useRef<DocEditDraft | undefined>(restoredDraft);
  const mountedRef = useRef(true);
  const cancelButtonRef = useRef<HTMLButtonElement>(null);
  const pendingFocusCancelRef = useRef(false);
  const inserter = useRef<((markdown: string) => void) | undefined>(undefined);
  const files = useAttach(doc.doc.ref);
  const [saving, setSaving] = useState(false);
  const [dirty, setDirty] = useState(() => baseline === undefined || initial !== baseline);
  const [confirmingCancel, setConfirmingCancel] = useState(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const keepEditing = useCallback(() => {
    pendingFocusCancelRef.current = true;
    setConfirmingCancel(false);
  }, []);

  useEscapeLayer(confirmingCancel && !saving, keepEditing, "overlay");

  useLayoutEffect(() => {
    if (confirmingCancel || !pendingFocusCancelRef.current) return;
    pendingFocusCancelRef.current = false;
    cancelButtonRef.current?.focus({ preventScroll: true });
  }, [confirmingCancel]);

  // So the two never overlap: no attaching while saving, no saving while a file is uploading. A link that
  // arrived after the text was sent would be dropped, its file uploaded but in no Doc.
  const attach = async (picked: File[]): Promise<void> => {
    if (saving) return;
    const markdown = await files.attach(picked);
    if (markdown !== undefined) inserter.current?.(markdown);
  };
  const waiting = saving || files.busy;
  const [refusal, setRefusal] = useState<Refusal | undefined>();
  const [choices, setChoices] = useState<(ConflictChoice | undefined)[]>([]);

  const handleChange = (next: string): void => {
    text.current = next;
    const nextDirty = baseline === undefined || next !== baseline;
    if (nextDirty) {
      const entry: DocEditDraft = { baseVersion: base, content: next };
      docDrafts.set(doc.doc.ref, entry);
      lastRecorded.current = entry;
    } else if (lastRecorded.current !== undefined) {
      docDrafts.clear(doc.doc.ref, lastRecorded.current);
      lastRecorded.current = undefined;
    }
    setDirty(nextDirty);
    setConfirmingCancel(false);
  };

  const discardChanges = (): void => {
    docDrafts.clear(doc.doc.ref, { baseVersion: base, content: text.current });
    lastRecorded.current = undefined;
    onClose();
  };

  // What the writer has already confirmed goes with every later try: a Doc both settled and in conflict
  // is refused for one, then the other, and each answer must survive the other's retry.
  const confirmed = useRef<{ reopen?: boolean; resolutions?: ReturnType<typeof resolutionsFor> }>({});
  const save = (extra: { reopen?: boolean; resolutions?: ReturnType<typeof resolutionsFor> } = {}): void => {
    // Choices add up: a conflict settled by an earlier try is not shown again, but still needs its choice.
    const resolutions = withChoices(confirmed.current.resolutions ?? [], extra.resolutions ?? []);
    confirmed.current = { ...confirmed.current, ...extra, ...(resolutions.length === 0 ? {} : { resolutions }) };
    const submitted: DocEditDraft = { baseVersion: base, content: text.current };
    setConfirmingCancel(false);
    setSaving(true);
    api
      .submitDoc(doc.doc.ref, { base_version: base, content: submitted.content, publish_drafts: true, ...confirmed.current })
      .then(
        () => {
          docDrafts.clear(doc.doc.ref, submitted);
          void onRefresh();
          if (mountedRef.current) onClose();
        },
        (failure: unknown) => {
          if (!mountedRef.current) return;
          if (failure instanceof ApiError && failure.code === "DOC_CONFLICT") {
            const details = failure.body as DocConflictDetails;
            setChoices(details.conflicts.map(() => undefined));
            setRefusal({ kind: "conflict", details });
          } else if (failure instanceof ApiError && failure.code === "DOC_SETTLED") {
            setRefusal({ kind: "settled", message: failure.message });
          } else {
            setRefusal({ kind: "other", message: messageOf(failure) });
          }
        },
      )
      .finally(() => {
        if (mountedRef.current) setSaving(false);
      });
  };

  return (
    <div className="flex min-h-[70vh] flex-col md:min-h-0 md:flex-1">
      {doc.doc.version > base && (
        <p role="status" className="bg-amber-100 px-4 py-1.5 text-sm text-amber-900 dark:bg-amber-950 dark:text-amber-200">
          {doc.doc.ref} changed while you were editing (it is at version {doc.doc.version}). Saving merges your changes with those.
        </p>
      )}
      <Suspense fallback={<p className="flex-1 px-4 py-3 text-sm text-ink-500">Loading the editor…</p>}>
        <DocEditor
          initial={initial}
          label={`Text of ${doc.doc.ref}`}
          onChange={handleChange}
          onFiles={(picked) => void attach(picked)}
          inserter={inserter}
          readOnly={saving}
        />
      </Suspense>
      {refusal?.kind === "conflict" && (
        <Conflicts
          details={refusal.details}
          choices={choices}
          onChoose={(index, choice) => setChoices((now) => now.map((old, at) => (at === index ? choice : old)))}
        />
      )}
      {refusal?.kind === "settled" && (
        <p role="alert" className={`${ALERT} px-4 pt-2`}>
          {doc.doc.ref} is settled. Save anyway to change it; it then is working again.
        </p>
      )}
      {refusal?.kind === "other" && (
        <p role="alert" className={`${ALERT} px-4 pt-2`}>
          {refusal.message}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2 px-4 py-2.5">
        {refusal?.kind === "conflict" ? (
          <button
            type="button"
            className={PRIMARY_BUTTON}
            disabled={waiting || choices.some((choice) => choice === undefined)}
            onClick={() => save({ resolutions: resolutionsFor(refusal.details.conflicts, choices) })}
          >
            Save with these choices
          </button>
        ) : refusal?.kind === "settled" ? (
          <button type="button" className={PRIMARY_BUTTON} disabled={waiting} onClick={() => save({ reopen: true })}>
            Save anyway
          </button>
        ) : (
          <button type="button" className={PRIMARY_BUTTON} disabled={waiting} onClick={() => save()}>
            {drafts === 0 ? "Save" : `Save and publish ${drafts} ${drafts === 1 ? "comment" : "comments"}`}
          </button>
        )}
        {confirmingCancel ? (
          <div role="group" aria-label="Confirm discarding changes" className="flex flex-wrap items-center gap-2">
            <span className="text-sm text-ink-700 dark:text-ink-200">Discard unsaved changes?</span>
            <button type="button" className={DANGER_BUTTON} disabled={saving} onClick={discardChanges}>
              Discard changes
            </button>
            <button type="button" className={OUTLINE_BUTTON} disabled={saving} onClick={keepEditing}>
              Keep editing
            </button>
          </div>
        ) : (
          <button
            ref={cancelButtonRef}
            type="button"
            className={QUIET_BUTTON}
            disabled={saving}
            onClick={() => {
              if (!dirty) {
                onClose();
                return;
              }
              setConfirmingCancel(true);
            }}
          >
            Cancel
          </button>
        )}
        <AttachButton busy={files.busy} disabled={saving} onFiles={(picked) => void attach(picked)} />
        {saving && <span className="text-sm text-ink-500">Saving…</span>}
        {files.problem !== undefined && (
          <span role="alert" className={ALERT}>
            {files.problem}
          </span>
        )}
      </div>
    </div>
  );
}

interface ConflictsProps {
  readonly details: DocConflictDetails;
  readonly choices: readonly (ConflictChoice | undefined)[];
  onChoose(index: number, choice: ConflictChoice): void;
}

/** Each place both sides changed, theirs beside the user's, to keep one of. */
function Conflicts({ details, choices, onChoose }: ConflictsProps) {
  return (
    <section aria-label="Conflicts" className="max-h-[50%] overflow-y-auto border-b border-ink-200 px-4 py-3 dark:border-ink-800">
      <p role="alert" className="text-sm font-medium">
        Nothing was saved. Since you started, others changed {details.conflicts.length === 1 ? "a place" : `${details.conflicts.length} places`} you changed too.
        Choose which to keep in each; the rest of both is kept.
      </p>
      <ol className="mt-3 space-y-4">
        {details.conflicts.map((conflict, index) => (
          <li key={`${index}:${conflict.theirs}`}>
            <p className="text-xs break-words text-ink-500">It was: {conflict.base === "" ? "(nothing)" : conflict.base}</p>
            <div className="mt-1.5 grid gap-2 sm:grid-cols-2">
              {(
                [
                  ["theirs", `Keep theirs (${conflict.their_authors.map((handle) => `@${handle}`).join(", ")})`, conflict.theirs],
                  ["yours", "Keep yours", conflict.yours],
                ] as const
              ).map(([side, label, text]) => (
                <label
                  key={side}
                  className={`flex cursor-pointer flex-col gap-1 rounded-md border p-2 text-sm ${
                    choices[index] === side ? "border-signal-600 ring-1 ring-signal-600" : "border-ink-300 dark:border-ink-700"
                  }`}
                >
                  <span className="flex items-center gap-1.5 text-xs font-medium text-ink-600 dark:text-ink-300">
                    <input type="radio" name={`conflict-${index}`} checked={choices[index] === side} onChange={() => onChoose(index, side)} />
                    {label}
                  </span>
                  <span className="font-mono text-xs break-words whitespace-pre-wrap">{text === "" ? "(removed)" : text}</span>
                </label>
              ))}
            </div>
          </li>
        ))}
      </ol>
    </section>
  );
}

interface CommentsProps {
  readonly docRef: string;
  readonly content: string;
  readonly outline: DocOutline;
  readonly comments: readonly DocCommentDto[];
  readonly actorsByHandle: ReadonlyMap<string, ActorDto>;
  readonly fallbackOpenCount: number;
  readonly loading: boolean;
  readonly loadError: Error | null;
  readonly visible: boolean;
  readonly collapsible: boolean;
  onCollapse(): void;
  readonly commentBoxRef: RefObject<HTMLTextAreaElement | null>;
  /** Live text selected inside `.doc-prose`. */
  readonly liveSelected: string;
  /** Quote explicitly attached to the comment composer, if any. */
  readonly attachedQuote: string | undefined;
  onAttachQuote(quote: string): void;
  onClearQuote(): void;
  /** While the text is being edited, drafts are published by saving it. */
  readonly editing: boolean;
  readonly highlightedCommentNumber?: number | undefined;
  onJumpToQuote(start: number, end: number): void;
  onJumpToSection(slug: string): void;
}

function Comments({
  docRef,
  content,
  outline,
  comments,
  actorsByHandle,
  fallbackOpenCount,
  loading,
  loadError,
  visible,
  collapsible,
  onCollapse,
  commentBoxRef,
  liveSelected,
  attachedQuote,
  onAttachQuote,
  onClearQuote,
  editing,
  highlightedCommentNumber,
  onJumpToQuote,
  onJumpToSection,
}: CommentsProps) {
  const { api } = useSession();
  const queries = useQueryClient();
  const [body, setBody] = useState("");
  const [draft, setDraft] = useState(false);
  const [busy, setBusy] = useState(false);
  const mentions = useMentions(docRef, commentBoxRef, body, setBody, busy);
  const [error, setError] = useState<string | undefined>();
  const [showResolved, setShowResolved] = useState(false);
  const refresh = (): Promise<void> => queries.invalidateQueries({ queryKey: ["docs"] });

  const threads = threadsOf(comments);
  const open = threads.filter((thread) => thread.root.state === "published" && thread.root.resolved === null);
  const resolved = threads.filter((thread) => thread.root.resolved !== null);
  const draftThreads = threads.filter((thread) => thread.root.state === "draft");
  const drafts = draftsOf(comments).length;

  const activeQuote = attachedQuote !== undefined ? checkQuote(attachedQuote, content) : undefined;
  const liveQuote =
    attachedQuote === undefined && liveSelected.trim() !== "" ? checkQuote(liveSelected, content) : undefined;

  const act = (work: Promise<unknown>, after?: () => void): void => {
    setBusy(true);
    setError(undefined);
    work
      .then(() => {
        after?.();
        return refresh();
      })
      .catch((failure: unknown) => setError(messageOf(failure)))
      .finally(() => setBusy(false));
  };

  const canSubmit = !busy && body.trim() !== "" && (activeQuote === undefined || activeQuote.ok);

  const submitComment = (): void => {
    if (!canSubmit) return;
    act(
      api.comment(docRef, {
        body: body.trim(),
        ...(activeQuote?.ok === true ? { quote: activeQuote.quote } : {}),
        ...(draft ? { draft: true } : {}),
      }),
      () => {
        setBody("");
        onClearQuote();
      },
    );
  };

  const onSubmit = (event: FormEvent): void => {
    event.preventDefault();
    submitComment();
  };

  const displayedOpenCount = loading ? fallbackOpenCount : open.length;

  return (
    <aside
      id={DOC_COMMENTS_ID}
      aria-label="Comments"
      hidden={!visible}
      className={`${visible ? "flex" : "hidden"} flex-col border-t border-ink-200 bg-ink-50/60 md:min-h-0 md:w-80 md:shrink-0 md:border-t-0 md:border-l dark:border-ink-800 dark:bg-ink-950/40`}
    >
      <div className="flex items-center justify-between gap-2 px-3 pt-2.5 pb-2">
        <h2 className="text-sm font-semibold">
          Comments <span className="font-normal text-ink-400">{displayedOpenCount} open</span>
        </h2>
        {collapsible && (
          <button
            type="button"
            aria-label="Hide comments"
            title="Hide comments"
            onClick={onCollapse}
            className={`${ICON_BUTTON} -mr-1 max-md:hidden`}
          >
            <Icon name="next" className="size-4" />
          </button>
        )}
      </div>
      <div className="space-y-2.5 px-3 pb-3 md:min-h-0 md:flex-1 md:overflow-y-auto">
        {drafts > 0 && (
          <div className="flex items-center gap-2 rounded-lg border border-amber-300/80 bg-amber-50/90 px-2.5 py-1.5 text-xs text-amber-950 dark:border-amber-500/35 dark:bg-amber-950/50 dark:text-amber-100">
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
        {[...draftThreads, ...open].map((thread) => (
          <ThreadView
            key={thread.root.number}
            docRef={docRef}
            thread={thread}
            actorsByHandle={actorsByHandle}
            outline={outline}
            busy={busy}
            editing={editing}
            highlighted={highlightedCommentNumber === thread.root.number}
            onJumpToQuote={onJumpToQuote}
            onJumpToSection={onJumpToSection}
            act={act}
          />
        ))}
        {loading ? (
          <p className="text-sm text-ink-500">Loading comments…</p>
        ) : loadError !== null ? (
          <p role="alert" className={`${ALERT} text-xs`}>
            {messageOf(loadError)}
          </p>
        ) : (
          open.length === 0 && drafts === 0 && <p className="text-sm text-ink-500">No open comments.</p>
        )}
        {resolved.length > 0 && (
          <button type="button" className={QUIET_BUTTON} onClick={() => setShowResolved((shown) => !shown)}>
            {showResolved ? "Hide" : "Show"} {resolved.length} resolved
          </button>
        )}
        {showResolved &&
          resolved.map((thread) => (
            <ThreadView
              key={thread.root.number}
              docRef={docRef}
              thread={thread}
              actorsByHandle={actorsByHandle}
              outline={outline}
              busy={busy}
              editing={editing}
              highlighted={highlightedCommentNumber === thread.root.number}
              onJumpToQuote={onJumpToQuote}
              onJumpToSection={onJumpToSection}
              act={act}
            />
          ))}
      </div>
      <form onSubmit={onSubmit} className="space-y-2 border-t border-ink-200 px-3 py-2.5 dark:border-ink-800">
        <div className="flex flex-wrap items-center gap-1.5 text-xs">
          {attachedQuote === undefined && liveQuote !== undefined ? (
            liveQuote.ok ? (
              <button
                type="button"
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => {
                  onAttachQuote(liveQuote.quote);
                  commentBoxRef.current?.focus({ preventScroll: true });
                }}
                className="inline-flex h-5 items-center gap-1 rounded-md border border-signal-300 bg-signal-50 px-2 text-[11px] font-medium text-signal-800 transition-colors hover:border-signal-500 hover:bg-signal-100 dark:border-signal-700 dark:bg-signal-950/70 dark:text-signal-200"
              >
                Quote selection
              </button>
            ) : (
              <span className="min-w-0 flex-1 truncate text-amber-800 dark:text-amber-300" title={liveQuote.reason}>
                {liveQuote.reason}
              </span>
            )
          ) : attachedQuote !== undefined ? (
            <span className="font-medium text-ink-700 dark:text-ink-200">Quoting selection</span>
          ) : (
            <span className="text-ink-400 dark:text-ink-500">Whole Doc · select text to quote</span>
          )}
          <button
            type="button"
            aria-pressed={draft}
            onClick={() => setDraft((now) => !now)}
            className={`ml-auto inline-flex h-5 items-center gap-1 rounded-md border px-2 text-[11px] font-medium transition-colors ${
              draft
                ? "border-amber-500/60 bg-amber-50 text-amber-950 dark:border-amber-400/50 dark:bg-amber-950/60 dark:text-amber-100"
                : "border-ink-200 bg-white text-ink-600 hover:bg-ink-100 hover:text-ink-900 dark:border-ink-700 dark:bg-ink-900 dark:text-ink-300 dark:hover:bg-ink-800"
            }`}
          >
            {draft && <span aria-hidden="true" className="size-1.5 rounded-full bg-amber-500" />}
            <span>Draft</span>
          </button>
        </div>

        {activeQuote !== undefined &&
          (activeQuote.ok ? (
            <div
              data-doc-attached-quote
              className="flex items-start gap-1.5 rounded-md border border-ink-200/80 border-l-2 border-l-signal-500 bg-white px-2.5 py-1.5 text-xs text-ink-700 dark:border-ink-800 dark:border-l-signal-400 dark:bg-ink-900 dark:text-ink-300"
            >
              <p className="min-w-0 flex-1 line-clamp-2 break-words">{activeQuote.quote}</p>
              <button
                type="button"
                aria-label="Remove quoted text"
                title="Remove quoted text"
                onClick={onClearQuote}
                className={`${ICON_BUTTON_SM} -my-0.5 -mr-1`}
              >
                <Icon name="close" className="size-3.5" />
              </button>
            </div>
          ) : (
            <div className="flex items-start gap-1.5 rounded-md border border-amber-300/80 bg-amber-50/80 px-2.5 py-1.5 text-xs text-amber-900 dark:border-amber-500/40 dark:bg-amber-950/40 dark:text-amber-200">
              <p className="min-w-0 flex-1 break-words">{activeQuote.reason}</p>
              <button
                type="button"
                aria-label="Remove quoted text"
                title="Remove quoted text"
                onClick={onClearQuote}
                className={`${ICON_BUTTON_SM} -my-0.5 -mr-1`}
              >
                <Icon name="close" className="size-3.5" />
              </button>
            </div>
          ))}

        <div className="relative">
          {mentions.list}
          <textarea
            {...mentions.fieldProps}
            ref={commentBoxRef}
            aria-label="New comment"
            placeholder={attachedQuote !== undefined ? "Comment on the quoted text…" : "Comment on the whole Doc…"}
            rows={2}
            maxLength={MAX_DOC_COMMENT_LENGTH}
            className={`${FIELD} w-full resize-y`}
            value={body}
            // Clearing it once posted must not take what was typed meanwhile.
            readOnly={busy}
            onChange={(event) => {
              setBody(event.target.value);
              mentions.onChange(event);
            }}
            onKeyDown={(event) => {
              if (mentions.onKeyDown(event)) return;
              if (isCommentSubmitChord(event, mentions.isComposingKey(event))) {
                event.preventDefault();
                if (!event.repeat) submitComment();
              }
            }}
          />
        </div>
        {error !== undefined && (
          <p role="alert" className={`${ALERT} text-xs`}>
            {error}
          </p>
        )}
        <div className="flex items-center justify-between gap-2">
          <button type="submit" className={PRIMARY_BUTTON} disabled={!canSubmit}>
            {draft ? "Save draft" : "Comment"}
          </button>
          <span aria-hidden="true" className="font-mono text-[11px] text-ink-400 max-sm:hidden dark:text-ink-500">
            ⌘↵
          </span>
        </div>
      </form>
    </aside>
  );
}

interface ThreadViewProps {
  readonly docRef: string;
  readonly thread: Thread;
  readonly actorsByHandle: ReadonlyMap<string, ActorDto>;
  readonly outline: DocOutline;
  readonly busy: boolean;
  readonly editing: boolean;
  readonly highlighted: boolean;
  onJumpToQuote(start: number, end: number): void;
  onJumpToSection(slug: string): void;
  act(work: Promise<unknown>, after?: () => void): void;
}

function ThreadView({
  docRef,
  thread,
  actorsByHandle,
  outline,
  busy,
  editing,
  highlighted,
  onJumpToQuote,
  onJumpToSection,
  act,
}: ThreadViewProps) {
  const { api } = useSession();
  const [reply, setReply] = useState<string | undefined>();
  const { root, replies } = thread;
  const anchor = root.anchor;
  const isResolved = root.resolved !== null;
  const isDraftThread = root.state === "draft";
  const resolvedAnchor = useMemo(
    () => (anchor === null ? null : resolveCommentAnchor(anchor, outline)),
    [anchor, outline],
  );

  const cardSurface = isDraftThread
    ? "border-dashed border-amber-400/90 bg-amber-50/40 dark:border-amber-500/55 dark:bg-amber-950/20"
    : isResolved
      ? "border-ink-200/70 bg-ink-50/65 opacity-80 dark:border-ink-800/75 dark:bg-ink-900/55"
      : "border-ink-200/90 bg-white shadow-xs dark:border-ink-800 dark:bg-ink-900";

  return (
    <article
      id={`doc-comment-${root.number}`}
      aria-label={`Comment ${root.number}`}
      data-doc-highlighted={highlighted ? "true" : undefined}
      className={`scroll-mt-4 rounded-lg border p-2.5 ${cardSurface}`}
    >
      {anchor !== null && resolvedAnchor !== null && (
        <div className="mb-2 rounded-r-md border-l-2 border-signal-400 bg-ink-50/80 px-2 py-1 text-xs break-words text-ink-600 dark:bg-ink-800/60 dark:text-ink-300">
          {!editing && resolvedAnchor.kind === "quote" ? (
            <button
              type="button"
              onClick={() => onJumpToQuote(resolvedAnchor.start, resolvedAnchor.end)}
              title="Jump to quoted passage in Doc"
              className="group block w-full rounded-r px-1 py-0.5 -ml-1 text-left transition-colors hover:bg-signal-50/80 dark:hover:bg-ink-700/70"
            >
              {resolvedAnchor.sectionLabel !== null && (
                <span className="mb-0.5 block truncate font-medium text-ink-700 group-hover:text-ink-950 dark:text-ink-200 dark:group-hover:text-white">
                  § {resolvedAnchor.sectionLabel}
                </span>
              )}
              <span className="line-clamp-2 group-hover:text-ink-900 dark:group-hover:text-ink-100">{anchor.quote}</span>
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
              <span className="line-clamp-2">{anchor.quote}</span>
              {anchor.changed_in_version !== null && (
                <span className="mt-0.5 block text-amber-700 dark:text-amber-400">
                  The text changed in version {anchor.changed_in_version}.
                </span>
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
            className={comment.reply_to === null ? "" : "mt-2.5 border-t border-ink-100 pt-2 dark:border-ink-800"}
          >
            <div className="flex flex-wrap items-center gap-1.5 text-xs text-ink-500 dark:text-ink-400">
              <Avatar
                handle={comment.author}
                agent={actor?.kind === "agent"}
                size="tiny"
                seed={actor?.avatar_seed}
              />
              <span className="min-w-0 font-medium break-words text-ink-900 dark:text-ink-100">@{comment.author}</span>
              {actor?.kind === "agent" && <AgentTag />}
              <span>{formatTime(comment.created_at)}</span>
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
          {reply === undefined ? (
            <>
              <button type="button" className={`${QUIET_BUTTON} px-2 py-1 text-xs`} onClick={() => setReply("")}>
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
              reply={reply}
              setReply={setReply}
              busy={busy}
              label={`Reply to comment ${root.number}`}
              onCancel={() => setReply(undefined)}
              onSubmit={() => act(api.comment(docRef, { body: reply.trim(), reply_to: root.number }), () => setReply(undefined))}
            />
          )}
        </div>
      )}
    </article>
  );
}

interface ReplyFormProps {
  readonly docRef: string;
  readonly reply: string;
  setReply(reply: string): void;
  readonly busy: boolean;
  readonly label: string;
  onCancel(): void;
  onSubmit(): void;
}

function ReplyForm({ docRef, reply, setReply, busy, label, onCancel, onSubmit }: ReplyFormProps) {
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
        autoFocus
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
