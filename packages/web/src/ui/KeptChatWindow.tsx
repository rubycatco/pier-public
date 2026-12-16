import { Dialog } from "@base-ui/react/dialog";
import { useLayoutEffect, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";

import { Minus, SquareArrowOutUpRight } from "lucide-react";
import { chatPlacement, chatUnread, chatView, type KeptChat } from "../messages/keptChat.ts";
import { paneHref, traceHash } from "../paneRoute.ts";
import { hashForTarget, isPlainLeftClick, navigateHash, placeFromHash } from "../routes.ts";
import { Avatar, Icon, ICON_BUTTON, PAGE_TITLE } from "./bits.tsx";
import { useCompositionTracker } from "./KeyboardShortcuts.tsx";
import { ChatCoverContext, PaneContext, usePane, type ChatCover } from "./PaneContext.ts";
import { useActors, useChannels, useDesktopSidebarLayout, useInbox, useLocationHash } from "./session.ts";

type Placement = ReturnType<typeof chatPlacement>;
const modalSelector = '[role="dialog"][aria-modal="true"]:not([data-closed])';

/** Watch the actual panel edges, including a custom width, a split, a trace and a Doc's own comments. */
function usePlacement(hash: string) {
  const [layout, setLayout] = useState<Placement>();
  useLayoutEffect(() => {
    const main = document.querySelector("main");
    if (!main) return;
    const measure = () => {
      const width = document.documentElement.clientWidth;
      const height = window.innerHeight;
      const left = main.getBoundingClientRect().left;
      let edge = width;
      let bottom = height;
      for (const node of main.querySelectorAll("[data-side-pane], #doc-comments, [data-composer-box]")) {
        const rect = node.getBoundingClientRect();
        if (!rect.width) continue;
        if (node.hasAttribute("data-composer-box")) {
          if (!node.closest("[data-side-pane]")) bottom = Math.min(bottom, rect.top);
        } else {
          edge = Math.min(edge, rect.left);
        }
      }
      const next = chatPlacement(width, height, left, edge, bottom);
      setLayout((old) => old && old.right === next.right && old.bottom === next.bottom && old.compact === next.compact ? old : next);
    };
    const resize = new ResizeObserver(measure);
    const targets = "[data-side-pane], #doc-comments, [data-composer-box]";
    const observe = () => {
      resize.disconnect();
      resize.observe(main);
      for (const node of main.querySelectorAll(targets)) resize.observe(node);
      measure();
    };
    const changes = new MutationObserver((records) => {
      if (records.some((record) => [...record.addedNodes, ...record.removedNodes].some((node) =>
        node instanceof Element && (node.matches(targets) || node.querySelector(targets))))) observe();
    });
    changes.observe(main, { childList: true, subtree: true });
    window.addEventListener("resize", measure);
    observe();
    return () => {
      window.removeEventListener("resize", measure);
      changes.disconnect();
      resize.disconnect();
    };
  }, [hash]);
  return layout;
}

export function KeptChatWindow({ chat, change, setCover, children }: {
  chat: KeptChat;
  change(chat?: KeptChat): void;
  setCover(cover: ChatCover): void;
  children: ReactNode;
}) {
  const hash = useLocationHash();
  const pane = usePane();
  const desktop = useDesktopSidebarLayout();
  const layout = usePlacement(hash);
  const { target: displayTarget, label } = chatView(chat, useChannels().data?.channels);
  const target = !chat.parentId && chat.threadId ? chat.threadId : displayTarget;
  const entry = chatUnread(chat, target, useInbox().data?.entries);
  const peer = useActors().data?.actors.find((actor) => "@" + actor.handle === target);
  const [full, setFull] = useState(false);
  const [obscured, setObscured] = useState(false);
  const restore = useRef<HTMLButtonElement>(null);
  const focusRestore = useRef(false);
  const panel = useRef<HTMLElement>(null);
  const composition = useCompositionTracker();
  const expanded = full || (layout && !layout.compact && !chat.minimized);
  const title = chat.seq === undefined && !chat.between ? label.replace(/^[#@]/, "") : label;
  const overMessages = placeFromHash(hash)?.kind === "conversation";

  useLayoutEffect(() => {
    setCover(full ? "all" : expanded && overMessages ? "main" : "none");
    return () => setCover("none");
  }, [expanded, full, overMessages, setCover]);

  useLayoutEffect(() => {
    if (!expanded) {
      if (focusRestore.current) restore.current?.focus({ preventScroll: true });
      focusRestore.current = false;
      return;
    }
    const check = () => setObscured([...document.querySelectorAll(modalSelector)].some((el) => !el.contains(panel.current)));
    const changes = new MutationObserver((records) => {
      if (records.some((record) => record.type === "attributes" ||
        [...record.addedNodes, ...record.removedNodes].some((node) =>
          node instanceof Element && (node.matches(modalSelector) || node.querySelector(modalSelector))))) check();
    });
    changes.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["aria-modal", "data-closed"] });
    check();
    return () => changes.disconnect();
  }, [expanded]);

  // A phone's Back gesture returns to the same page, including any open detail and its scroll position.
  useLayoutEffect(() => {
    if (!full) return;
    const back = () => {
      if (!history.state?.pierChat) setFull(false);
    };
    window.addEventListener("popstate", back);
    return () => window.removeEventListener("popstate", back);
  }, [full]);

  function minimize() {
    focusRestore.current = true;
    if (full) {
      if (history.state?.pierChat) history.back();
      else setFull(false);
    } else change({ ...chat, minimized: true });
  }

  function open() {
    if (layout?.compact) {
      history.pushState({ ...history.state, pierChat: true }, "");
      setFull(true);
    } else {
      change({ ...chat, minimized: false });
      requestAnimationFrame(() => panel.current?.focus({ preventScroll: true }));
    }
  }

  function show(href: string, opener?: HTMLElement | null) {
    const next = paneHref(pane.base, href);
    if (next === hash) {
      if (full) minimize();
      document.querySelector<HTMLElement>("main [data-side-pane]")?.focus({ preventScroll: true });
    } else if (pane.open || full) {
      window.open(href, "_blank", "noopener");
    } else if (next) pane.show(href, opener);
    else navigateHash(href);
  }

  function link(event: MouseEvent) {
    if (!isPlainLeftClick(event) || !(event.target instanceof Element)) return;
    const anchor = event.target.closest<HTMLAnchorElement>("a[href]");
    const href = anchor?.getAttribute("href");
    if (!anchor || !event.currentTarget.contains(anchor) || !href?.startsWith("#/")) return;
    event.preventDefault();
    event.stopPropagation();
    if (anchor.hasAttribute("data-open-chat") && !pane.open && !full) navigateHash(href);
    else show(href, anchor);
  }

  if (!layout) return null;
  const picture = peer ? <Avatar handle={peer.handle} agent={peer.kind === "agent"} size={expanded ? "tiny" : "icon"} seed={peer.avatar_seed} />
    : <Icon name={chat.seq !== undefined || chat.between ? "thread" : "hash"} className="size-4 shrink-0" />;
  if (!expanded) {
    const count = entry && entry.unread > 0 ? (entry.unread_capped ? "99+" : String(entry.unread)) : "";
    const button = (
      <button
        type="button" ref={restore} onClick={open} data-restore-chat
        title={label} aria-label={`Open ${label}${count ? `, ${count} unread` : ""}${entry?.mentioned ? ", mentions you" : ""}`}
        style={desktop && !layout.compact ? { right: layout.right, bottom: layout.bottom } : undefined}
        className={desktop
          ? `fixed z-40 flex max-w-52 items-center gap-2 rounded-lg border border-ink-300 bg-white px-3 py-2 text-sm font-semibold shadow-lg hover:bg-ink-50 dark:border-ink-600 dark:bg-ink-900 dark:hover:bg-ink-800 ${layout.compact ? "bottom-20 left-4" : ""}`
          : "flex min-w-0 flex-1 flex-col items-center justify-center gap-0.5 px-1 text-[10px] leading-3 font-medium"}
      >
        <span className="flex shrink-0 items-center gap-1">
          {picture}
          {count && <span className="rounded-full bg-signal-100 px-1 text-[11px] leading-4 font-bold text-signal-700 dark:bg-signal-950 dark:text-signal-100">{entry?.mentioned && "@"}{count}</span>}
        </span>
        <span className="max-w-full truncate">{title}</span>
        {desktop && <Icon name="expand" className="size-3.5 shrink-0 text-ink-500" />}
      </button>
    );
    const slot = document.getElementById("kept-chat-nav");
    return !desktop && slot ? createPortal(button, slot) : button;
  }

  const controls = {
    ...pane, trace: undefined, floating: false, show,
    inspect(message, where, trigger) {
      if (pane.open || full || !paneHref(pane.base, hashForTarget(target))) {
        const id = typeof message === "string" ? message : message.id;
        window.open(traceHash(hashForTarget(target), id), "_blank", "noopener");
      } else pane.inspect(message, where, trigger);
    },
  } satisfies typeof pane;
  const content = (
    <section
      data-kept-chat tabIndex={-1} ref={panel} aria-label={`Kept chat with ${label}`}
      className={`flex min-h-0 flex-col overflow-hidden bg-white outline-none focus-visible:ring-2 focus-visible:ring-signal-500 dark:bg-ink-900 ${full
        ? "h-full"
        : "fixed z-40 w-[376px] rounded-lg border border-ink-300 shadow-[0_16px_44px_rgb(50_28_48/0.16),0_3px_10px_rgb(44_26_42/0.09)] dark:border-ink-600 dark:shadow-2xl"}`}
      style={full ? undefined : {
        right: layout.right, bottom: layout.bottom, height: chat.seq === undefined ? 468 : 528,
        maxHeight: `calc(100dvh - ${layout.bottom + 16}px)`,
      }}
      onClickCapture={link}
      onCompositionStart={composition.onCompositionStart} onCompositionEnd={composition.onCompositionEnd}
      onBlur={composition.onBlur} onKeyUp={composition.onKeyUp}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || full || event.defaultPrevented || event.repeat || composition.isComposingKey(event.nativeEvent)) return;
        if (document.querySelector(`${modalSelector}, [role="menu"]:not([data-closed]), [role="listbox"][data-open]`)) return;
        event.preventDefault();
        event.stopPropagation();
        minimize();
      }}
    >
      <header className="flex h-11 shrink-0 items-center gap-1 border-b border-ink-200 bg-ink-100 px-2 dark:border-ink-700 dark:bg-ink-800">
        {full && <button type="button" aria-label="Back to page" className={ICON_BUTTON} onClick={minimize}><Icon name="back" /></button>}
        <div className="mr-auto flex min-w-0 items-center gap-2 px-1">
          {picture}<h2 className={`truncate ${PAGE_TITLE}`}>{title}</h2>
        </div>
        <a href={hashForTarget(target)} data-open-chat aria-label="Open full conversation" title="Open full conversation" className={ICON_BUTTON}>
          <SquareArrowOutUpRight aria-hidden="true" className="size-4 shrink-0" />
        </a>
        {!full && <button type="button" className={ICON_BUTTON} aria-label="Minimize chat" title="Minimize chat" onClick={minimize}>
          <Minus aria-hidden="true" className="size-4 shrink-0" />
        </button>}
        <button type="button" aria-label="Stop keeping this chat open" title="Stop keeping this chat open" className={ICON_BUTTON}
          onClick={() => { if (full && history.state?.pierChat) history.back(); change(); }}>
          <Icon name="close" />
        </button>
      </header>
      <PaneContext value={controls}>
        <ChatCoverContext value={obscured ? "all" : "none"}>{children}</ChatCoverContext>
      </PaneContext>
    </section>
  );
  if (!full) return content;
  return (
    <Dialog.Root open onOpenChange={(next) => { if (!next) minimize(); }}>
      <Dialog.Portal>
        <Dialog.Popup aria-label={label} aria-modal="true" initialFocus={panel}
          className="fixed inset-x-0 top-[var(--app-offset-top,0px)] z-40 h-[var(--app-height,100dvh)] bg-white pt-[var(--safe-top)] pr-[var(--safe-right)] pb-[var(--safe-bottom)] pl-[var(--safe-left)] dark:bg-ink-900">
          {content}
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
