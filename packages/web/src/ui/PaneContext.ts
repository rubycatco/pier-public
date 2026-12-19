import { createContext, useContext, type Dispatch, type SetStateAction } from "react";

import type { PaneRoute } from "../paneRoute.ts";

export interface WorkspacePane extends PaneRoute {
  readonly docked: boolean;
  readonly maximized: boolean;
  readonly floating: boolean;
  setDocked: Dispatch<SetStateAction<boolean>>;
  setMaximized: Dispatch<SetStateAction<boolean>>;
  show(href: string, opener?: HTMLElement | null, nested?: boolean): void;
  /**
   * Puts another detail in the open one's place, read on to rather than opened from it (T-1193: the next unread
   * thread). The history entry and where it came from are kept, so one close goes back to where the first was opened.
   */
  step(href: string): void;
  close(): void;
}

const paneMedia = () => window.matchMedia("(min-width: 64rem)");
export const widePaneLayout = (): boolean => paneMedia().matches;
export function subscribePaneLayout(notify: () => void): () => void {
  const media = paneMedia();
  media.addEventListener("change", notify);
  return () => media.removeEventListener("change", notify);
}

export const PaneContext = createContext<WorkspacePane | null>(null);
export type ChatCover = "none" | "main" | "all";
export const ChatCoverContext = createContext<ChatCover>("none");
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
  const cover = useContext(ChatCoverContext);
  if (cover === "all" || (cover === "main" && !inside)) return true;
  return !inside && Boolean(pane?.floating);
}
