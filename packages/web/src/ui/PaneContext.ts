import { createContext, useContext, type Dispatch, type SetStateAction } from "react";

import { mediaStore } from "../pwa/viewport.ts";
import type { PaneRoute } from "../paneRoute.ts";

export interface WorkspacePane extends PaneRoute {
  readonly wide: boolean;
  readonly docked: boolean;
  readonly maximized: boolean;
  readonly floating: boolean;
  setDocked(docked: boolean): void;
  setMaximized: Dispatch<SetStateAction<boolean>>;
  show(href: string, opener?: HTMLElement | null, nested?: boolean): void;
  /**
   * Puts another detail in the open one's place, read on to rather than opened from it (T-1193: the next unread
   * thread). The history entry and where it came from are kept, so one close goes back to where the first was opened.
   */
  step(href: string): void;
  close(): void;
}

export const [subscribePaneLayout, widePaneLayout] = mediaStore("(min-width: 64rem)");
export const [subscribeSplitLayout, splitPaneLayout] = mediaStore("(min-width: 80rem)");

export const PaneContext = createContext<WorkspacePane | null>(null);
export const InsidePane = createContext(false);
export function usePane(): WorkspacePane {
  const pane = useContext(PaneContext);
  if (!pane) throw new Error("A side panel needs its workspace.");
  return pane;
}

/** A background conversation cannot be read through an opaque floating panel. */
export function usePaneCovered(): boolean {
  const pane = useContext(PaneContext);
  const inside = useContext(InsidePane);
  return !inside && Boolean(pane?.floating);
}
