/** The bars at the top of what is open. */
const bars = new Set<HTMLElement>();
let sizes: ResizeObserver | undefined;
let told: number | undefined;

/** `--page-top` is where the lowest of them that is in sight ends, from the top of the app. The kit's toasts come under it. */
function tell(): void {
  const top = document.getElementById("root")?.getBoundingClientRect().top ?? 0;
  const ends = [...bars].map((bar) => bar.getBoundingClientRect()).filter(({ width }) => width > 0).map(({ bottom }) => bottom - top);
  const end = ends.length === 0 ? undefined : Math.max(...ends);
  if (end === told) return;
  told = end;
  if (end === undefined) document.documentElement.style.removeProperty("--page-top");
  else document.documentElement.style.setProperty("--page-top", `${end}px`);
}

/**
 * The `ref` of such a bar: a page's header, a pane's, that of the phone's list, and the notices above them. A notice that
 * comes or goes moves the header without a change in the header's own size.
 */
export function topBar(bar: HTMLElement | null): (() => void) | undefined {
  if (bar === null) return undefined;
  bars.add(bar);
  // It reports the first size too, before the page is drawn.
  (sizes ??= new ResizeObserver(tell)).observe(bar);
  return () => {
    bars.delete(bar);
    sizes?.unobserve(bar);
    tell();
  };
}
