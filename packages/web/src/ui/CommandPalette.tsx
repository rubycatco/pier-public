import { Dialog } from "@base-ui/react/dialog";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from "react";

import { paletteItems, paletteSections, type PaletteActionId, type PaletteItem } from "../commandPalette.ts";
import { readRecentPlaces, recentKeyForPlace } from "../recentPlaces.ts";
import { openShortcut } from "../tasks/boardNavigation.ts";
import { DOCS_HASH, navigateHash, type Place } from "../routes.ts";
import { ChannelIcon, Icon, GROUP_LABEL } from "./bits.tsx";
import { Keycap, useCompositionTracker, useShowShortcuts } from "./KeyboardShortcuts.tsx";
import { reportFailure, SURFACE, toasts } from "./kit.tsx";
import { leavePageIntent, runPageIntent } from "./pageIntents.ts";
import { messageOf, useActors, useChannels, useDocs, useSession, useTasks } from "./session.ts";

const PAGE_ICONS: Readonly<Record<string, Parameters<typeof Icon>[0]["name"]>> = {
  "page:threads": "thread",
  "page:decisions": "check",
  "page:activity": "activity",
  "page:board": "board",
  "page:docs": "docs",
  "page:saved": "saved",
  "page:search": "search",
  "page:runs": "runs",
  "page:computers": "computers",
  "page:usage": "usage",
  "page:manage": "manage",
  "page:settings": "settings",
  "action:new-task": "plus",
  "action:new-doc": "plus",
  "action:mark-tasks-read": "check",
  "action:mark-docs-read": "check",
  "action:copy-link": "copy",
  "action:shortcuts": "toc",
};

function ItemIcon({ item }: { readonly item: PaletteItem }) {
  const className = "size-4 text-ink-500 dark:text-ink-400";
  if (item.kind === "channel") return <ChannelIcon kind={item.private === true ? "private" : "channel"} className={className} />;
  if (item.kind === "dm") return <Icon name="at" className={className} />;
  if (item.kind === "task") return <Icon name="task" className={className} />;
  if (item.kind === "doc") return <Icon name="docs" className={className} />;
  if (item.kind === "search") return <Icon name="search" className={className} />;
  return <Icon name={PAGE_ICONS[item.id] ?? "next"} className={className} />;
}

export interface CommandPaletteProps {
  readonly open: boolean;
  onClose(): void;
  /** What had focus when the palette opened, which gets it back when the palette closes without choosing anything. */
  focusBefore(): Element | null;
  readonly place: Place | undefined;
  onNewTask(): void;
  onOpenShortcuts(): void;
}

/**
 * The ⌘K / Ctrl+K command palette (T-425): find a channel, person, Task, Doc or page and open it, or run an action.
 * What it lists and in which order is `commandPalette.ts`; this draws it and does what is chosen.
 */
export function CommandPalette({ open, onClose, focusBefore, place, onNewTask, onOpenShortcuts }: CommandPaletteProps) {
  // Closing by choosing something leaves focus to the page it opens (or the dialog it starts); Esc returns it.
  const returnFocusRef = useRef(true);
  // What was chosen runs once the palette has gone, so its focus trap does not pull back the focus the page it opens
  // (or the dialog it starts) gives to a field.
  const afterCloseRef = useRef<(() => void) | undefined>(undefined);
  useEffect(() => {
    if (!open) return;
    returnFocusRef.current = true;
    afterCloseRef.current = undefined;
  }, [open]);
  const close = (returnFocus: boolean, after?: () => void): void => {
    returnFocusRef.current = returnFocus;
    afterCloseRef.current = after;
    onClose();
  };
  return (
    <Dialog.Root
      open={open}
      onOpenChange={(next) => !next && close(true)}
      onOpenChangeComplete={(isOpen) => {
        if (isOpen) return;
        const after = afterCloseRef.current;
        afterCloseRef.current = undefined;
        after?.();
      }}
    >
      <Dialog.Portal>
        <Dialog.Backdrop className="fixed inset-0 z-50 bg-ink-950/30 transition-opacity duration-100 data-ending-style:opacity-0 data-starting-style:opacity-0 dark:bg-ink-950/60" />
        <Dialog.Viewport className="fixed inset-x-0 top-[var(--app-offset-top,0px)] z-50 flex h-[var(--app-height,100dvh)] items-start justify-center pt-[max(0.75rem,var(--safe-top))] pr-[max(0.75rem,var(--safe-right))] pl-[max(0.75rem,var(--safe-left))] sm:pt-[12vh]">
          <Dialog.Popup
            aria-modal="true"
            data-command-palette=""
            finalFocus={() => {
              if (!returnFocusRef.current) return false;
              const before = focusBefore();
              return before instanceof HTMLElement && before.isConnected ? before : true;
            }}
            className={`${SURFACE} flex max-h-[min(32rem,calc(var(--app-height,100dvh)-1.5rem-var(--safe-top)))] w-full max-w-xl flex-col overflow-hidden transition-[scale,opacity] duration-100 ease-out data-ending-style:scale-[0.98] data-ending-style:opacity-0 data-starting-style:scale-[0.98] data-starting-style:opacity-0`}
          >
            <Dialog.Title className="sr-only">Command palette</Dialog.Title>
            {/* The popup is mounted only while open (and while it fades out): each opening starts afresh. */}
            <PaletteBody place={place} onClose={close} onNewTask={onNewTask} onOpenShortcuts={onOpenShortcuts} />
          </Dialog.Popup>
        </Dialog.Viewport>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function PaletteBody({
  place,
  onClose,
  onNewTask,
  onOpenShortcuts,
}: {
  readonly place: Place | undefined;
  onClose(returnFocus: boolean, after?: () => void): void;
  onNewTask(): void;
  onOpenShortcuts(): void;
}) {
  const { api, me, boardView } = useSession();
  const queries = useQueryClient();
  // Mounted only while the palette is on screen, so these are read (and kept fresh) only then. They are the Board's,
  // the Docs page's and the sidebar's own queries.
  const channels = useChannels().data?.channels;
  const actors = useActors().data?.actors;
  const openTasks = useTasks("open").data?.tasks;
  const closedTasks = useTasks("closed").data?.tasks;
  const docs = useDocs().data?.docs;
  const [recent] = useState(() => readRecentPlaces(globalThis.localStorage, me.id));
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const composition = useCompositionTracker();
  const listId = useId();
  const showShortcuts = useShowShortcuts();

  const items = useMemo(
    () =>
      paletteItems({
        meId: me.id,
        showShortcuts,
        channels: channels ?? [],
        actors: actors ?? [],
        tasks: [...(openTasks ?? []), ...(closedTasks ?? [])],
        docs: docs ?? [],
      }),
    [me.id, channels, actors, openTasks, closedTasks, docs, showShortcuts],
  );
  const currentKey = useMemo(
    () =>
      recentKeyForPlace(place, {
        channelId: (target) => channels?.find((channel) => channel.target === target)?.id,
        actorId: (handle) => actors?.find((actor) => actor.handle === handle)?.id,
      }),
    [place, channels, actors],
  );
  const sections = useMemo(() => paletteSections(items, query, recent, currentKey), [items, query, recent, currentKey]);
  const flat = useMemo(() => sections.flatMap((section) => section.items), [sections]);
  const activeIndex = flat.length === 0 ? -1 : Math.min(active, flat.length - 1);
  const optionId = (index: number): string => `${listId}-option-${index}`;
  const activeId = activeIndex < 0 ? undefined : optionId(activeIndex);

  useEffect(() => {
    if (activeId !== undefined) document.getElementById(activeId)?.scrollIntoView({ block: "nearest" });
  }, [activeId]);

  const markRead = async (kind: "task" | "doc"): Promise<void> => {
    const noun = kind === "task" ? "Tasks" : "Docs";
    try {
      const { marked } = await api.markAllRead(kind);
      await queries.invalidateQueries({ queryKey: ["inbox"] });
      toasts.add({ title: marked === 0 ? `No unread ${noun}` : `Marked ${noun} read`, timeout: 2500 });
    } catch (error) {
      reportFailure(`Could not mark ${noun} as read`, messageOf(error));
    }
  };

  const runAction = (action: PaletteActionId): void => {
    switch (action) {
      case "new-task":
        onClose(false, onNewTask);
        return;
      case "new-doc":
        onClose(false, () => {
          if (runPageIntent("new-doc")) return;
          leavePageIntent("new-doc");
          navigateHash(DOCS_HASH, "push");
        });
        return;
      case "mark-tasks-read":
        onClose(true, () => void markRead("task"));
        return;
      case "mark-docs-read":
        onClose(true, () => void markRead("doc"));
        return;
      case "copy-link":
        // Safari lets a page write to the clipboard only while handling the key or click itself.
        navigator.clipboard.writeText(location.href).then(
          () => toasts.add({ title: "Link copied", timeout: 2000 }),
          (error: unknown) => reportFailure("Could not copy the link", messageOf(error)),
        );
        onClose(true);
        return;
      case "shortcuts":
        onClose(false, onOpenShortcuts);
        return;
    }
  };

  const choose = (item: PaletteItem | undefined): void => {
    if (item === undefined) return;
    if ("go" in item.run) {
      const hash = item.run.go;
      onClose(false, () => openShortcut(hash, boardView));
      return;
    }
    runAction(item.run.action);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    // While an input method composes, ↑/↓ pick its candidates and Enter confirms one: all of them are its own.
    if (composition.isComposingKey(event.nativeEvent)) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      if (event.altKey || event.metaKey || event.ctrlKey || flat.length === 0) return;
      event.preventDefault();
      const step = event.key === "ArrowDown" ? 1 : -1;
      setActive((activeIndex + step + flat.length) % flat.length);
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      if (!event.repeat) choose(flat[activeIndex]);
    }
  };

  let index = 0;
  return (
    <>
      <div className="flex shrink-0 items-center gap-2.5 border-b border-ink-200 px-3.5 dark:border-ink-700/80">
        <Icon name="search" className="size-4 text-ink-400 dark:text-ink-500" />
        <input
          autoFocus
          type="text"
          role="combobox"
          aria-expanded="true"
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={activeId}
          aria-label="Jump to a channel, person, Task, Doc or page, or run an action"
          placeholder="Jump to… or type a command"
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="off"
          spellCheck={false}
          enterKeyHint="go"
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setActive(0);
          }}
          onKeyDown={onKeyDown}
          onCompositionStart={composition.onCompositionStart}
          onCompositionEnd={composition.onCompositionEnd}
          onKeyUp={composition.onKeyUp}
          onBlur={composition.onBlur}
          data-command-palette-input=""
          className="min-w-0 flex-1 bg-transparent py-3 text-base outline-none placeholder:text-ink-500 sm:text-sm dark:placeholder:text-ink-400"
        />
        <Keycap>Esc</Keycap>
      </div>
      <div id={listId} role="listbox" aria-label="Results" className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-1.5">
        {sections.map((section) => (
          <div key={section.title ?? "results"} role="group" aria-label={section.title ?? "Results"} className="pb-1 last:pb-0">
            {section.title !== undefined && (
              <p
                aria-hidden="true"
                className={`px-2 pt-1.5 pb-1 ${GROUP_LABEL}`}
              >
                {section.title}
              </p>
            )}
            {section.items.map((item) => {
              const at = index++;
              const selected = at === activeIndex;
              return (
                <div
                  key={item.id}
                  id={optionId(at)}
                  role="option"
                  aria-selected={selected}
                  data-palette-item={item.id}
                  onPointerMove={() => {
                    if (!selected) setActive(at);
                  }}
                  onPointerDown={(event) => event.preventDefault()}
                  onClick={() => choose(item)}
                  className={`flex cursor-default items-center gap-2.5 rounded-lg px-2 py-2 text-sm pointer-coarse:min-h-11 ${
                    selected ? "bg-ink-100 text-ink-950 dark:bg-ink-700/70 dark:text-white" : "text-ink-700 dark:text-ink-200"
                  }`}
                >
                  <ItemIcon item={item} />
                  <span className="min-w-0 truncate">{item.label}</span>
                  {item.detail !== undefined && (
                    <span className="min-w-0 shrink truncate text-xs text-ink-500 dark:text-ink-400">{item.detail}</span>
                  )}
                  {item.keys !== undefined && (
                    <span className="ml-auto flex shrink-0 items-center gap-0.5 max-sm:hidden" aria-hidden="true">
                      {item.keys.map((key) => (
                        <Keycap key={key}>{key}</Keycap>
                      ))}
                    </span>
                  )}
                </div>
              );
            })}
          </div>
        ))}
      </div>
    </>
  );
}
