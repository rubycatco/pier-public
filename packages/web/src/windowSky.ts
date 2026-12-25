import type { Crew } from "./skyCrew.ts";

/**
 * The sky now over the top of the window, and the strips that show it (T-1781). The page arranges and paints it, so the
 * strips in the frame around the page, which load first, know nothing of what is in it. With no page to give them a
 * sky they stay as they are.
 */
export interface WindowSky {
  /** The strip in the page's header. Its lower edge is the horizon. */
  readonly strip: HTMLElement;
  /**
   * Lays it out over a header as large as `page`, between the strips there are, as a pane can float over it. The words
   * to keep clear are in `words`, or can be anywhere without it. Gives what paints the part behind one of the strips and
   * says whether it could. `crew` is who is about, on the days a sky shows them.
   */
  arrange(words: Element | null, page: DOMRect, strips: readonly DOMRect[], crew: Crew | undefined): (canvas: HTMLCanvasElement, box: DOMRect) => boolean;
}

let sky: WindowSky | undefined;
let crew: Crew | undefined;
let changes: MutationObserver | undefined;
let widths: ResizeObserver | undefined;
let sizes: ResizeObserver | undefined;
const strips = new Set<HTMLCanvasElement>();

/** A phone has nothing beside the header, and a channel's header has two lines there. */
export const isPhone = (): boolean => window.innerWidth < 640;

/** A strip shows its part only where its lower edge is on the horizon. */
function show(): void {
  const all = [...strips].map((canvas) => ({ canvas, strip: canvas.parentElement!, box: canvas.parentElement!.getBoundingClientRect() }));
  const seen = all.filter(({ box }) => box.width > 0);
  // In a small window a pane covers the page, and has its sky. Its words come and go without a sign.
  const page = sky && (seen.find(({ strip }) => strip === sky!.strip) ?? seen.find(({ strip }) => strip.closest("main") !== null));
  // On a computer a header that needs two lines has words where the horizon would be.
  const paint = page !== undefined && (page.box.height <= 60 || isPhone()) ? sky!.arrange(page.strip === sky!.strip ? page.strip.parentElement : null, page.box, seen.map(({ box }) => box), crew) : undefined;
  for (const { canvas, strip, box } of all) {
    const level = box.width > 0 && Math.abs(box.bottom - (page?.box.bottom ?? NaN)) < 1;
    strip.toggleAttribute("data-sky", level && paint !== undefined && paint(canvas, box));
  }
}

/** How high the page's header is that has the sky, if one is in sight. */
export const skyHeight = (): number | undefined => sky?.strip.getBoundingClientRect().height || undefined;

export function setWindowSky(next: WindowSky | undefined): void {
  sky = next;
  followWords();
  show();
}

/** Says who is about for a sky that shows them. */
export function setCrew(next: Crew | undefined): void {
  crew = next;
  followWords();
  show();
}

/** What there is in a header that a picture between has to keep clear of. */
export const WORDS = "h1, a, button, p, span, img, svg";

/** A header's words can change, or widen as their font arrives, without its page giving the sky anew. What is between them then has to move. */
function followWords(): void {
  changes?.disconnect();
  widths?.disconnect();
  if (crew === undefined || sky === undefined) return;
  const header = sky.strip.parentElement!;
  changes ??= new MutationObserver(() => {
    followWords();
    show();
  });
  changes.observe(header, { childList: true, characterData: true, subtree: true });
  widths ??= new ResizeObserver(show);
  for (const each of header.querySelectorAll(WORDS)) widths.observe(each);
}

/**
 * Keeps `canvas` in step with the sky until the returned function is called. A strip that comes, goes or changes size
 * can move what is in all of them, so then they are all shown again, before the page is drawn.
 */
export function addSkyStrip(canvas: HTMLCanvasElement): () => void {
  const strip = canvas.parentElement!;
  strips.add(canvas);
  (sizes ??= new ResizeObserver(show)).observe(strip);
  show();
  return () => {
    strips.delete(canvas);
    sizes?.unobserve(strip);
    show();
  };
}
