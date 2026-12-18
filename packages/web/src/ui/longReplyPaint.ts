/**
 * On a phone WebKit can scroll past the painted tiles of the message list before it
 * paints the next ones, cutting through a line halfway up a long reply (T-1131).
 * Ask WebKit to paint a visible reply taller than the viewport as one layer.
 * The opacity hint leaves the offset parent and message positions intact.
 */
export function keepLongRepliesPainted(scroller: HTMLElement, list: HTMLElement): () => void {
  const visible = new Set<HTMLElement>();
  const sizes = new ResizeObserver(() => {
    const height = scroller.clientHeight;
    for (const row of visible) {
      row.style.willChange = height > 0 && row.offsetHeight > height ? "opacity" : "";
    }
  });
  sizes.observe(scroller);

  const release = (row: HTMLElement) => {
    if (!visible.delete(row)) return;
    sizes.unobserve(row);
    row.style.willChange = "";
  };
  // Leave offscreen rows in the list so WebKit can paint them ahead of the scroll position.
  const visibility = new IntersectionObserver((entries) => {
    for (const { target, isIntersecting } of entries) {
      if (!(target instanceof HTMLElement)) continue;
      if (isIntersecting && target.parentElement === list) {
        visible.add(target);
        sizes.observe(target);
      } else release(target);
    }
  }, { root: scroller });

  // Keep the visible reply's layer through appends and prepends, even while WebKit is scrolling.
  const watch = (node: Node) => {
    if (node instanceof HTMLElement && node.hasAttribute("data-conv-seq")) visibility.observe(node);
  };
  for (const row of list.children) watch(row);
  const changes = new MutationObserver((records) => {
    for (const { removedNodes, addedNodes } of records) {
      for (const row of removedNodes) {
        if (!(row instanceof HTMLElement)) continue;
        visibility.unobserve(row);
        release(row);
      }
      for (const row of addedNodes) watch(row);
    }
  });
  changes.observe(list, { childList: true });
  return () => {
    changes.disconnect();
    visibility.takeRecords();
    visibility.disconnect();
    sizes.disconnect();
    for (const row of visible) row.style.willChange = "";
  };
}
