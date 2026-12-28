import { useCallback, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type MouseEvent, type ReactNode } from "react";

import { DOC_REF_PATTERN } from "@pier/shared/protocol";
import type { MenuAction } from "@pier/design/kit";

import { loadSidePaneDocked, saveSidePaneDocked } from "../sidePane.ts";
import { withMessage } from "../routeHash.ts";
import { paneHref, paneRoute, samePaneSource } from "../paneRoute.ts";
import { currentPushedFrom, goBackFromPage, keptDepth } from "../backTo.ts";
import { hashForDoc, hashForTarget, isPlainLeftClick, navigateHash, placeFromHash, threadOf } from "../routes.ts";
import { DiscussionDocLink } from "./DiscussionDocLink.tsx";
import { Conversation } from "./Conversation.tsx";
import { LazyTaskPaneSlot } from "./LazyPanels.tsx";
import { createLazyComponent, LazySlot } from "./LazySlot.tsx";
import { PaneContext, splitPaneLayout, subscribePaneLayout, subscribeSplitLayout, widePaneLayout } from "./PaneContext.ts";
import { useCompactViewport } from "./session.ts";
import { PanePageLink, SidePane, sidePaneMainClass } from "./SidePane.tsx";
import { useKeepScroll } from "./useKeepScroll.ts";

const Doc = createLazyComponent(async () => (await import("./DocPage.tsx")).DocPage);

const blockDismiss = '[role="dialog"][aria-modal="true"]:not([data-closed]), [role="menu"]:not([data-closed]), [role="listbox"][data-open]';

/** The parent stays mounted. Only the detail changes on navigation. */
export function WorkspacePanes({ hash, children }: { readonly hash: string; readonly children: ReactNode }) {
  const route = useMemo(() => paneRoute(hash), [hash]);
  const { base, open, task, detail } = route;
  const source = placeFromHash(base);
  const wide = useSyncExternalStore(subscribePaneLayout, widePaneLayout);
  const extraWide = useSyncExternalStore(subscribeSplitLayout, splitPaneLayout);
  const [preferred, setPreferred] = useState(loadSidePaneDocked);
  const setDocked = useCallback((next: boolean) => {
    setPreferred(next);
    saveSidePaneDocked(next);
  }, []);
  // Threads defaults to a split from lg. Below lg the primary page is hidden even with a saved split.
  const threads = source?.kind === "activity" && source.threads === true;
  const docked = wide && (preferred ?? (extraWide || threads));
  const [maximized, setMaximized] = useState(false);
  const [previousBase, setPreviousBase] = useState(base);
  if (base !== previousBase) setPreviousBase(base);
  if (maximized && (!open || !samePaneSource(previousBase, base))) setMaximized(false);
  const floating = open && (!docked || maximized);
  const opener = useRef<HTMLElement | null>(null);
  const keepScroll = useKeepScroll(open);
  const last = useRef(route);
  const focusComposer = useRef<HTMLElement | null>(null);

  // Only entries we pushed ourselves can safely go back. A pasted or bookmarked link has no such parent.
  const close = useCallback(() => {
    if (history.state?.pierPane === location.hash || currentPushedFrom() !== undefined) goBackFromPage();
    else navigateHash(base, "replace");
  }, [base]);

  const visit = useCallback((next: string, nested: boolean, state?: object) => {
    if (next === location.hash) return;
    const replace = open && !nested;
    const owned = !replace || history.state?.pierPane === location.hash;
    navigateHash(next, replace ? "replace" : "push", { ...state, ...(replace ? keptDepth() : {}), ...(owned ? { pierPane: next } : {}) });
  }, [open]);

  const show = useCallback((href: string, trigger?: HTMLElement | null, nested = false) => {
    const place = placeFromHash(href);
    const next = place?.kind === "conversation" && place.details ? href : paneHref(base, href);
    if (!next) return;
    const inside = nested || Boolean(trigger?.closest("[data-side-pane]"));
    if (!inside) opener.current = trigger ?? null;
    const review = trigger?.closest<HTMLElement>("[data-request-target]")?.dataset.requestTarget;
    visit(next, inside, review?.startsWith("D-") ? { activityComments: review, fromActivity: base } : undefined);
  }, [base, visit]);

  const step = useCallback((href: string) => {
    const next = paneHref(base, href);
    if (!next || next === location.hash) return;
    const owned = history.state?.pierPane === location.hash;
    navigateHash(next, "replace", { ...history.state, ...(owned ? { pierPane: next } : {}) });
  }, [base]);

  useLayoutEffect(() => {
    const prev = last.current;
    last.current = route;
    // Clicking the main composer leaves the entire stack, including any nested references.
    if (focusComposer.current?.isConnected && open && prev !== route) {
      close();
      return;
    }
    if (prev.open && !open && focusComposer.current?.isConnected) {
      focusComposer.current.focus({ preventScroll: true });
      focusComposer.current = null;
    } else if (prev.open && !open && prev.base === base) {
      opener.current?.focus({ preventScroll: true });
      opener.current = null;
    }
  }, [route, base, open, close]);

  const context = useMemo(() => ({
    ...route, wide, floating, docked, maximized, setDocked, setMaximized, show, step, close,
  }), [route, wide, floating, docked, maximized, setDocked, show, step, close]);

  const pressed = useRef<EventTarget | null>(null);
  const onClick = (event: MouseEvent<HTMLDivElement>) => {
    const target = event.target;
    if (!(target instanceof Element) || !event.currentTarget.contains(target) || !isPlainLeftClick(event)) return;
    const link = target.closest<HTMLAnchorElement>("a[href]");
    if (link) {
      const href = link.getAttribute("href")!;
      const kind = link.dataset.paneLink;
      if (kind !== undefined && (kind === "thread" || wide) && paneHref(base, href)) {
        event.preventDefault();
        show(href, link);
      }
      return;
    }
    if (!floating || !wide || event.detail === 0 || pressed.current !== target || target.closest("[data-side-pane]") ||
        !window.getSelection()?.isCollapsed || document.querySelector(blockDismiss)) return;
    if (target instanceof HTMLTextAreaElement && target.closest("[data-composer-box]")) {
      focusComposer.current = target;
      close();
    } else if (!target.closest('button,input,textarea,select,label,summary,form,[role="button"],[contenteditable],li,article,h1,h2,h3,p,pre,table,svg')) {
      close();
    }
  };

  const onToggleMaximize = () => setMaximized((now) => !now);
  const shell = { maximized, onToggleMaximize, onClose: close };
  // A new Doc has none yet, but becomes a Doc on this very page: it must not move to another place in the tree then.
  const supportsPanes = source && ["activity", "board", "conversation", "doc", "new-doc", "manage", "computers"].includes(source.kind);
  const backLabel = source?.kind === "board" ? "Back to Board"
    : source?.kind === "activity" ? (source.threads ? "Back to Threads" : "Back to Activity") : source?.kind === "conversation" ? `Back to ${source.target}`
    : "Back to Doc";
  const href = detail?.kind === "doc" ? hashForDoc(detail.ref, detail.section, detail.heading, detail.only) : detail ? withMessage(hashForTarget(detail.target), detail.message) : "";
  const title = detail?.kind === "doc" ? detail.ref : detail?.target ?? "";
  const isThread = detail?.kind === "conversation" && threadOf(detail.target) !== undefined;
  const conversation = detail?.kind === "conversation" && (
    <Conversation key={detail.target} target={detail.target} focusMessage={detail.message} asDetail />
  );

  return supportsPanes ? (
    <PaneContext value={context}>
      <div
        data-pane-workspace
        className="relative flex min-h-0 min-w-0 flex-1"
        onPointerDownCapture={(event) => {
          pressed.current = floating && !document.querySelector(blockDismiss) ? event.target : null;
        }}
        onClick={onClick}
      >
        {source.kind === "conversation" || source.kind === "manage" || source.kind === "computers" ? children : (
          <div ref={keepScroll} className={`min-h-0 min-w-0 flex-col ${sidePaneMainClass(open)}`}>{children}</div>
        )}
        {task && (
          <LazyTaskPaneSlot
            key={task} taskRef={task} backHref={base} backLabel={backLabel}
            onOpenTask={(ref) => show(hashForTarget(ref), null, true)}
            {...shell}
          />
        )}
        {detail && (isThread ? conversation : (
          <DetailPane
            key={title} title={title} href={href} chat={detail.kind === "conversation" ? detail.target : undefined}
            backHref={base} backLabel={backLabel} {...shell}
          >
            {detail.kind === "doc" ? (
              <LazySlot resetKey={detail.ref} label="this Doc">
                <Doc docRef={detail.ref} comment={detail.comment} section={detail.section} heading={detail.heading} only={detail.only} />
              </LazySlot>
            ) : conversation}
          </DetailPane>
        ))}
      </div>
    </PaneContext>
  ) : children;
}

/** A Doc or conversation opened beside the page. A phone puts the full-page link in More. */
function DetailPane({ title, href, chat, children, ...pane }: {
  readonly title: string;
  readonly href: string;
  /** The target of a conversation, including a Doc discussion. */
  readonly chat: string | undefined;
  readonly backHref: string;
  readonly backLabel: string;
  readonly maximized: boolean;
  onToggleMaximize(): void;
  onClose(): void;
  readonly children: ReactNode;
}) {
  const phone = useCompactViewport();
  const openLabel = `Open ${title} as a full page`;
  const more: MenuAction[] = [{ label: openLabel, onSelect: () => navigateHash(href) }];
  return (
    <SidePane
      ariaLabel={`Details of ${title}`} title={title}
      maximizeLabel={`Maximize ${title}`} restoreLabel={`Restore ${title} width`} closeLabel={`Close ${title}`}
      headerExtra={
        <>
          {chat !== undefined && DOC_REF_PATTERN.test(chat) && <DiscussionDocLink docRef={chat} />}
          {!phone && <PanePageLink href={href} label={openLabel} />}
        </>
      }
      more={phone ? more : undefined}
      {...pane}
    >
      {children}
    </SidePane>
  );
}
