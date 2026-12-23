export const MIN_SIDEBAR_WIDTH = 200;
const MAX_SIDEBAR_WIDTH = 400;
const STORAGE_KEY = "pier.sidebarWidth";

/** Constrain only the displayed width so the preferred width survives a narrow window. */
export function sidebarSize(workspace: number, preferred?: number) {
  const max = Math.max(MIN_SIDEBAR_WIDTH, Math.min(MAX_SIDEBAR_WIDTH, Math.floor(workspace / 3)));
  const automatic = workspace < 1160 ? 242 : 257;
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
