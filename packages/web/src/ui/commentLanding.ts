import { scrollItself, showItself } from "./pageScroll.ts";

/** Room left above it, so that it does not look cut off. */
const ABOVE = 12;

/** What is still loading above it moves it for no longer than this. */
const SETTLING_MS = 10_000;

/**
 * Brings the comment a Doc was opened at to the top of the list of comments (T-2172): its whole thread where that fits,
 * so that it is read with what it answers, else what the comment says. Threads above it grow as who got each comment and
 * what was changed for it arrive: it is held there meanwhile, until the reader scrolls. `comment` is what carries its
 * number: a reply, or for a first comment its thread's card, where the quoted passage comes before the words.
 */
export function landAtComment(comment: HTMLElement): void {
  const said = comment.querySelector<HTMLElement>("[data-comment-said]") ?? comment;
  // In a low window the list scrolls with the pane around it.
  showItself(comment);
  showItself(said);
  const list = comment.closest<HTMLElement>("[data-doc-comment-list]");
  if (list === null) return;
  const place = (): number => {
    const thread = comment.closest("article") ?? comment;
    const shown = thread.getBoundingClientRect().height + ABOVE <= list.clientHeight ? thread : said;
    scrollItself(list, list.scrollTop + shown.getBoundingClientRect().top - list.getBoundingClientRect().top - ABOVE);
    return list.scrollTop;
  };
  let top = place();
  const observer = new ResizeObserver(() => {
    if (!comment.isConnected || list.scrollTop !== top) return observer.disconnect();
    top = place();
  });
  for (const each of list.children) observer.observe(each);
  setTimeout(() => observer.disconnect(), SETTLING_MS);
}
