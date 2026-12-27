/** Scrolls the two sideways as one, whichever of them the writer or the cursor moves. */
export function scrollTogether(one: HTMLElement, other: HTMLElement): () => void {
  const put = new Map<HTMLElement, number>();
  const follow = (moved: HTMLElement, by: HTMLElement) => () => {
    // This one was put there: to answer would hold back the scroll of the other, which may still go on.
    if (put.get(moved) === moved.scrollLeft) return;
    put.delete(moved);
    by.scrollLeft = moved.scrollLeft;
    put.set(by, by.scrollLeft);
  };
  const [first, second] = [follow(one, other), follow(other, one)];
  first();
  one.addEventListener("scroll", first, { passive: true });
  other.addEventListener("scroll", second, { passive: true });
  return () => {
    one.removeEventListener("scroll", first);
    other.removeEventListener("scroll", second);
  };
}
