import { useCallback, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type MouseEvent, type ReactNode } from "react";
import type { MessageDto } from "@pier/shared/protocol";

import { withMessage } from "../routeHash.ts";
import { paneHref, paneRoute, traceHash } from "../paneRoute.ts";
import { currentPushedFrom } from "../backTo.ts";
import { hashForDoc, hashForTarget, isPlainLeftClick, navigateHash, placeFromHash, threadOf } from "../routes.ts";
import { LINK } from "./bits.tsx";
import { KeptChatHost } from "./KeptChatHost.tsx";
import { KeepDetailOpen } from "./KeepOpen.tsx";
import type { MenuAction } from "./kit.tsx";
import { Conversation } from "./Conversation.tsx";
import { LazyMessageTracePaneSlot, LazyTaskPaneSlot } from "./LazyPanels.tsx";
import { createLazyComponent, LazySlot } from "./LazySlot.tsx";
import type { MessageTraceTarget } from "./MessageTracePane.tsx";
import { PaneContext, subscribePaneLayout, widePaneLayout } from "./PaneContext.ts";
import { useCompactViewport } from "./session.ts";
import { SidePane, sidePaneMainClass } from "./SidePane.tsx";
import { useKeepScroll } from "./useKeepScroll.ts";

const Doc = createLazyComponent(async () => (await import("./DocPage.tsx")).DocPage);

const blockDismiss = '[role="dialog"][aria-modal="true"]:not([data-closed]), [role="menu"]:not([data-closed]), [role="listbox"][data-open]';

/** The parent stays mounted. Only the detail, and optionally its wake trace, change on navigation. */
export function WorkspacePanes({ hash, children }: { readonly hash: string; readonly children: ReactNode }) {
  const route = useMemo(() => paneRoute(hash), [hash]);
  const { base, open, task, detail, trace, withoutTrace } = route;
  const wide = useSyncExternalStore(subscribePaneLayout, widePaneLayout);
  const [splitRequested, setDocked] = useState(false);
  // A split can resume after a resize, but below lg the primary page is hidden and cannot be read.
  const docked = wide && splitRequested;
  const [maximized, setMaximized] = useState(false);
  const [previousBase, setPreviousBase] = useState(base);
  if (base !== previousBase) setPreviousBase(base);
  if (!open || previousBase !== base) {
    if (splitRequested) setDocked(false);
    if (maximized) setMaximized(false);
  }
  const floating = open && (!docked || maximized);
  const opener = useRef<HTMLElement | null>(null);
  const keepScroll = useKeepScroll(open);
  const traceOpener = useRef<HTMLElement | null>(null);
  const inspected = useRef<MessageTraceTarget | undefined>(undefined);
  const last = useRef(route);
  const focusComposer = useRef<HTMLElement | null>(null);

  // Only entries we pushed ourselves can safely go back. A pasted or bookmarked link has no such parent.
  const close = useCallback(() => {
    if (history.state?.pierPane === location.hash || currentPushedFrom() !== undefined) history.back();
    else navigateHash(trace ? withoutTrace : base, "replace");
  }, [base, trace, withoutTrace]);

  const visit = useCallback((next: string, nested: boolean, state?: object) => {
    if (next === location.hash) return;
    const replace = open && !nested;
    const owned = !replace || history.state?.pierPane === location.hash;
    navigateHash(next, replace ? "replace" : "push", { ...state, ...(owned ? { pierPane: next } : {}) });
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

  const inspect = useCallback((message: MessageDto | string, where = "", trigger?: HTMLElement | null) => {
    const target = typeof message === "string" ? { messageId: message } : {
      messageId: message.id, preview: message, conversationHint: { conversationId: message.conversation_id, target: where },
    };
    traceOpener.current = trigger ?? null;
    inspected.current = target;
    visit(traceHash(withoutTrace, target.messageId), !trace);
  }, [trace, visit, withoutTrace]);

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
    } else if (prev.trace && !trace && prev.withoutTrace === hash) {
      traceOpener.current?.focus({ preventScroll: true });
    } else if (prev.open && !open && prev.base === base) {
      opener.current?.focus({ preventScroll: true });
      opener.current = null;
    }
  }, [route, base, hash, open, trace, close]);

  const context = useMemo(() => ({
    ...route, floating, docked, maximized, setDocked, setMaximized, show, inspect, close,
  }), [route, floating, docked, maximized, show, inspect, close]);

  const pressed = useRef<EventTarget | null>(null);
  const onClick = (event: MouseEvent<HTMLDivElement>) => {
    const target = event.target;
    if (!(target instanceof Element) || !event.currentTarget.contains(target) || !isPlainLeftClick(event)) return;
    const link = target.closest<HTMLAnchorElement>("a[href]");
    if (link) {
      const href = link.getAttribute("href")!;
      const kind = link.dataset.paneLink;
      if (kind !== undefined && (kind === "thread" || kind === "today" || wide) && paneHref(base, href)) {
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
  const source = placeFromHash(base);
  const supportsPanes = source && ["today", "activity", "board", "conversation", "doc", "debug", "manage"].includes(source.kind);
  const backLabel = source?.kind === "today" ? "Back to Today" : source?.kind === "board" ? "Back to Board"
    : source?.kind === "activity" ? "Back to Activity" : source?.kind === "conversation" ? `Back to ${source.target}`
    : source?.kind === "debug" ? "Back to Debug" : "Back to Doc";
  const href = detail?.kind === "doc" ? hashForDoc(detail.ref, detail.section, detail.heading) : detail ? withMessage(hashForTarget(detail.target), detail.message) : "";
  const title = detail?.kind === "doc" ? detail.ref : detail?.target ?? "";
  const isThread = detail?.kind === "conversation" && threadOf(detail.target) !== undefined;
  const conversation = detail?.kind === "conversation" && (
    <Conversation key={detail.target} target={detail.target} taskView={detail.view ?? "conversation"} focusMessage={detail.message} asDetail />
  );

  const workspace = supportsPanes ? (
    <PaneContext value={context}>
      <div
        data-pane-workspace
        className="relative flex min-h-0 min-w-0 flex-1"
        onPointerDownCapture={(event) => {
          pressed.current = floating && !document.querySelector(blockDismiss) ? event.target : null;
        }}
        onClick={onClick}
      >
        {source.kind === "today" || source.kind === "conversation" || source.kind === "manage" ? children : (
          <div ref={keepScroll} className={`min-h-0 min-w-0 flex-col ${sidePaneMainClass(open)}`}>{children}</div>
        )}
        {task && (
          <LazyTaskPaneSlot
            key={task} taskRef={task} backHref={base} backLabel={backLabel} hidden={Boolean(trace)}
            onOpenTask={(ref) => show(hashForTarget(ref), null, true)}
            onDebug={inspect} debugMessageId={trace} {...shell}
          />
        )}
        {detail && (isThread ? conversation : (
          <DetailPane
            key={title} title={title} href={href} chat={detail.kind === "conversation" ? detail.target : undefined}
            backHref={base} backLabel={backLabel} hidden={Boolean(trace)} {...shell}
          >
            {detail.kind === "doc" ? (
              <LazySlot resetKey={detail.ref} label="this Doc">
                <Doc docRef={detail.ref} section={detail.section} heading={detail.heading} />
              </LazySlot>
            ) : conversation}
          </DetailPane>
        ))}
        {trace && (
          <LazyMessageTracePaneSlot
            key={trace} target={inspected.current?.messageId === trace ? inspected.current : { messageId: trace }}
            {...shell}
          />
        )}
      </div>
    </PaneContext>
  ) : children;
  return <KeptChatHost hash={hash} pane={context}>{workspace}</KeptChatHost>;
}

/**
 * A Doc or conversation opened beside the page. Rendered inside `KeptChatHost`, whose context the keep-open button
 * reads. A phone's header keeps back, the title, More and close (T-853), and offers no keep-open (T-870).
 */
function DetailPane({ title, href, chat, children, ...pane }: {
  readonly title: string;
  readonly href: string;
  /** The conversation shown, which may be kept open; undefined for a Doc. */
  readonly chat: string | undefined;
  readonly backHref: string;
  readonly backLabel: string;
  readonly hidden: boolean;
  readonly maximized: boolean;
  onToggleMaximize(): void;
  onClose(): void;
  readonly children: ReactNode;
}) {
  const phone = useCompactViewport();
  const more: MenuAction[] = [{ label: `Open ${title} as a full page`, onSelect: () => navigateHash(href) }];
  return (
    <SidePane
      ariaLabel={`Details of ${title}`} title={title}
      maximizeLabel={`Maximize ${title}`} restoreLabel={`Restore ${title} width`} closeLabel={`Close ${title}`}
      headerExtra={
        <>
          {!phone && chat !== undefined && <KeepDetailOpen target={chat} />}
          {!phone && <a href={href} className={`mr-1 text-xs ${LINK}`}>Open</a>}
        </>
      }
      more={phone ? more : undefined}
      {...pane}
    >
      {children}
    </SidePane>
  );
}
