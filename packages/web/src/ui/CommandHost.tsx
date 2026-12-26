import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";

import { SURFACE } from "@pier/design/kit";

import { paneRoute } from "../paneRoute.ts";
import { recentKeyForPlace, rememberRecentPlace } from "../recentPlaces.ts";
import type { Place } from "../routes.ts";
import { createLazyComponent, LazySlot } from "./LazySlot.tsx";
import { leavePageIntent, runPageIntent } from "./pageIntents.ts";
import { type TaskDialogRequest, useActors, useChannels, useSession } from "./session.ts";

const LazyCommandPalette = createLazyComponent(async () => (await import("./CommandPalette.tsx")).CommandPalette);
const LazyNewTaskDialog = createLazyComponent(async () => (await import("./NewTaskDialog.tsx")).NewTaskDialog);

/** Where a lazily loaded dialog's "Loading…" or "Try again" shows: top centre, over the page, gone while empty. */
const SLOT_FRAME = `${SURFACE} fixed top-3 left-1/2 z-50 -translate-x-1/2 empty:hidden`;

export interface CommandSurfaces {
  readonly paletteOpen: boolean;
  setPaletteOpen(open: boolean): void;
  /** The Board and Doc page supply their current context for the shortcut and palette. */
  startNewTask(): void;
  openTaskDialog(request: TaskDialogRequest): void;
  /** The palette and the New Task dialog, loaded the first time they are wanted. */
  readonly view: ReactNode;
}

/**
 * The command palette and the New Task dialog any page can open (T-425), and the record of places opened lately that
 * the palette lists first.
 */
export function useCommandSurfaces(place: Place | undefined, openShortcuts: () => void): CommandSurfaces {
  const { me } = useSession();
  const channels = useChannels().data?.channels;
  const actors = useActors().data?.actors;
  const [paletteOpen, setPaletteOpenState] = useState(false);
  const [paletteWanted, setPaletteWanted] = useState(false);
  const [newTask, setNewTask] = useState<TaskDialogRequest & { serial: number; open: boolean }>();
  const openTaskDialog = useCallback((request: TaskDialogRequest) => {
    setNewTask((previous) => ({ ...request, serial: (previous?.serial ?? 0) + 1, open: true }));
  }, []);

  const recentKey = recentKeyForPlace(place, {
    channelId: (target) => channels?.find((channel) => channel.target === target)?.id,
    actorId: (handle) => actors?.find((actor) => actor.handle === handle)?.id,
  });
  useEffect(() => {
    if (recentKey !== undefined) rememberRecentPlace(globalThis.localStorage, me.id, recentKey);
  }, [recentKey, me.id]);

  // What had focus when the palette opened (such as the message box), to give it back when it closes with Esc.
  const focusBeforePaletteRef = useRef<Element | null>(null);
  const setPaletteOpen = useCallback((open: boolean) => {
    if (open) {
      focusBeforePaletteRef.current = document.activeElement;
      setPaletteWanted(true);
    }
    setPaletteOpenState(open);
  }, []);

  const startNewTask = useCallback(() => {
    const docPane = paneRoute(location.hash).detail?.kind === "doc";
    if (docPane || place?.kind === "board" || place?.kind === "doc") {
      const intent = docPane ? "new-task-in-pane" : "new-task";
      if (!runPageIntent(intent)) leavePageIntent(intent);
      return;
    }
    openTaskDialog({ start: { kind: "global", place } });
  }, [place, openTaskDialog]);

  const view = (
    <>
      {paletteWanted && (
        <div className={SLOT_FRAME}>
          <LazySlot resetKey="command-palette" label="the command palette" compact>
            <LazyCommandPalette
              open={paletteOpen}
              onClose={() => setPaletteOpenState(false)}
              focusBefore={() => focusBeforePaletteRef.current}
              place={place}
              onNewTask={startNewTask}
              onOpenShortcuts={openShortcuts}
            />
          </LazySlot>
        </div>
      )}
      {newTask !== undefined && (
        <div className={SLOT_FRAME}>
          <LazySlot resetKey="new-task" label="the New Task form" compact>
            <LazyNewTaskDialog
              key={newTask.serial}
              {...newTask}
              onClose={() => setNewTask((current) => current && { ...current, open: false })}
            />
          </LazySlot>
        </div>
      )}
    </>
  );

  return { paletteOpen, setPaletteOpen, startNewTask, openTaskDialog, view };
}
