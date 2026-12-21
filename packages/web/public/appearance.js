// Run in the head before styles or the app arrive. The page policy requires a same-origin script.
// Keep this first paint in step with src/appearance.ts, which also handles later changes.
(() => {
  let scheme = matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  try {
    const saved = localStorage.getItem("pier.appearance");
    if (saved === "light" || saved === "dark") scheme = saved;
  } catch {
    // Storage is unavailable. Keep following the system.
  }
  document.documentElement.dataset.scheme = scheme;
  document.querySelector('meta[name="color-scheme"]').content = scheme;
  const tint = document.querySelector('meta[name="theme-color"]');
  tint.content = tint.dataset[scheme];
})();
