/** The browser owns the visual theme. Both themes follow the system color scheme. */
/** Listed in Settings in this order, the default first. */
export const THEMES = { "pixel-pier": "Pixel Pier", letterpress: "Letterpress" } as const;
export type Theme = keyof typeof THEMES;
/** A browser that has stored no choice gets this one; `index.html` and the web manifest start in it too. */
export const DEFAULT_THEME: Theme = "pixel-pier";
const KEY = "pier.theme";
const listeners = new Set<() => void>();
let theme: Theme = DEFAULT_THEME;

export const getTheme = (): Theme => theme;

export function subscribeTheme(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function isTheme(value: string | null): value is Theme {
  return value !== null && Object.hasOwn(THEMES, value);
}

export function readTheme(): Theme {
  try {
    const stored = localStorage.getItem(KEY);
    return isTheme(stored) ? stored : DEFAULT_THEME;
  } catch {
    return DEFAULT_THEME;
  }
}

function applyTheme(next: Theme): void {
  theme = next;
  document.documentElement.dataset.theme = next;
  for (const listener of listeners) listener();
}

/** Every choice is stored, the default included, so a later change of default does not override it. */
export function setTheme(next: Theme): void {
  applyTheme(next);
  try {
    localStorage.setItem(KEY, next);
  } catch {
    // The choice still works for this page when storage is unavailable.
  }
}

/** Apply the stored theme before React paints, including when the first screen is offline. */
export function installTheme(): void {
  for (const meta of document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')) {
    const original = meta.content;
    subscribeTheme(() => {
      meta.content = theme === "letterpress" ? meta.dataset.letterpress ?? original : original;
    });
  }
  applyTheme(readTheme());
  window.addEventListener("storage", (event) => {
    if (event.key === KEY || event.key === null) applyTheme(readTheme());
  });
}
