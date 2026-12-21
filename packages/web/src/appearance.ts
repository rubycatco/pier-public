/** Only a fixed choice is saved. The effective scheme can change without changing that choice. */
const KEY = "pier.appearance";
const DARK = "(prefers-color-scheme: dark)";
type Scheme = "light" | "dark";
type Appearance = "system" | Scheme;

export function readAppearance(): Appearance {
  try {
    const saved = localStorage.getItem(KEY);
    if (saved === "light" || saved === "dark") return saved;
  } catch {
    // A browser can deny access to localStorage itself.
  }
  return "system";
}

let preference: Appearance = "system";
let scheme: Scheme = "light";
const listeners = new Set<() => void>();

export const getAppearance = (): Appearance => preference;
export const getScheme = (): Scheme => scheme;

export function subscribeAppearance(notify: () => void): () => void {
  listeners.add(notify);
  return () => listeners.delete(notify);
}

function apply(): void {
  scheme = preference === "system" ? (matchMedia(DARK).matches ? "dark" : "light") : preference;
  document.documentElement.dataset.scheme = scheme;
  const native = document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]');
  if (native) native.content = scheme;
  const tint = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (tint) tint.content = tint.dataset[scheme]!;
  for (const notify of listeners) notify();
}

export function setAppearance(next: Appearance): void {
  try {
    if (next === "system") localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, next);
  } catch {
    // Keep the selection in this tab even when the browser cannot save it.
  }
  preference = next;
  apply();
}

/** Take over from the head script. The UI Kit can preview a scheme independently of the saved choice. */
export function installAppearance(preview?: Appearance): void {
  preference = preview ?? readAppearance();
  matchMedia(DARK).addEventListener("change", () => {
    if (preference === "system") apply();
  });
  if (preview === undefined) {
    window.addEventListener("storage", (event) => {
      if (event.key !== KEY && event.key !== null) return;
      preference = readAppearance();
      apply();
    });
  }
  apply();
}
