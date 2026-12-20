export const MIN_SIDEBAR_WIDTH = 200;
const MAX_SIDEBAR_WIDTH = 400;
const STORAGE_KEY = "pier.sidebarWidth";

/** Constrain only the displayed width so the preferred width survives a narrow window. */
export function sidebarSize(workspace: number, preferred?: number) {
  const max = Math.max(MIN_SIDEBAR_WIDTH, Math.min(MAX_SIDEBAR_WIDTH, Math.floor(workspace / 3)));
  // At 1024px the default leaves room for the kept chat beside the floating Task panel.
  const automatic = Math.max(240, Math.min(288, Math.round(workspace / 4)));
  const width = Math.max(MIN_SIDEBAR_WIDTH, Math.min(max, Math.round(preferred ?? automatic)));
  return { width, max };
}

export function loadSidebarWidth(): number | undefined {
  try {
    const saved = Number(localStorage.getItem(STORAGE_KEY));
    return Number.isInteger(saved) && saved >= MIN_SIDEBAR_WIDTH && saved <= MAX_SIDEBAR_WIDTH ? saved : undefined;
  } catch {
    return undefined;
  }
}

export function saveSidebarWidth(width: number | undefined): void {
  try {
    if (width === undefined) localStorage.removeItem(STORAGE_KEY);
    else localStorage.setItem(STORAGE_KEY, String(width));
  } catch {
    // The width still works for this session if the browser denies storage.
  }
}

/**
 * `pixel/theme.css` draws the harbor in the sidebar list's spare space once it is this high (`@container harbor`). The
 * workspace row sits on the harbor's water only then; otherwise it is a plain row under a rule.
 */
export const HARBOR_MIN_HEIGHT = 80;

export const harborShown = (height: number): boolean => height >= HARBOR_MIN_HEIGHT;
