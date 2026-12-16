# Working in `packages/web`

Facts about the web client and its browser tests that CI or real devices enforce. Each one cost a failed check or a bug to learn. Repository-wide rules are in the root `AGENTS.md`.

## Browser tests (`tests/web*.test.ts`)

- Every suite uses the shared fixture in `tests/web/harness.ts` (`describeWeb`, `webTest`) and imports protocol types through `../packages/shared/src/protocol/index.ts`. `tests/browserSuiteBoundaries.test.ts` scans the raw text of each suite and fails on the string literals `"@pier/web"` and `"vite"` (even inside mock payloads), on `vite build`, `child_process`, `webkit.launch(` and `createPgliteDatabase(`.
- `tests/webMobileViewport.test.ts` has a cap on its cases and lines (see `tests/browserSuiteBoundaries.test.ts`). Put a new flow in the suite for its area, such as `tests/webRuns.test.ts`, or start a new `tests/web<Area>.test.ts`.
- The server sends `Content-Security-Policy: default-src 'self'` without `'unsafe-eval'`, so Playwright's `page.waitForFunction` fails with `EvalError`. Poll instead: `await expect.poll(() => page.evaluate(...)).toBe(...)`.
- An active service worker bypasses `page.route`. Create the context with `serviceWorkers: "block"` when a test routes requests.
- Locally, `pnpm exec playwright install webkit` once; the suites skip without WebKit.
- A lazily loaded side pane (`LazySlot` with `pane`) opens as a loading shell with the same label and buttons, which the real pane replaces once its code arrives. A click pressed on the shell and released on its replacement does nothing: wait for something only the loaded pane shows before clicking in it (T-754).

## Bundle and assets

- `tests/webBundleBudget.test.ts` holds the first-screen budget: lazily loaded pages and panels must not be imported synchronously from the entry, no chunk may import the entry chunk back (shared code goes in a shared module; see `isSharedAppUiModule` in `src/pwa/webBundle.ts`), and it caps entry and first-screen bytes and the fonts the service worker precaches. Read it before adding imports to the entry or new fonts.
- Run `tests/webMentions.test.ts` after changing `SHARED_APP_UI_MODULES`: adding `messages/mention.ts` and the modules that import it there moved them into another chunk and left every mention in a message unhighlighted, with no error (T-928).
- A new lazily loaded page or panel uses `createLazyComponent` with `<LazySlot resetKey={...}>` from `src/ui/LazySlot.tsx` (see `src/ui/LazyRoutes.tsx`, `src/ui/LazyPanels.tsx`), not bare `React.lazy`: a failed load would stay rejected, and the service worker relies on the slot to avoid reloading the page on `vite:preloadError`.
- Runtime brand icons in `src/agents/brands/` are copies of the runtime library's assets; `tests/runtimeBrands.test.ts` compares them byte for byte and checks every runtime has one. Update them together when a runtime is added or that library is upgraded.

## React

- `main.tsx` renders inside `<StrictMode>`, which runs effect cleanups once on mount while keeping the same `useState` value. Never dispose a store created with `useState(() => create...())` in `useEffect(() => () => store.dispose(), [store])`: it is disposed before first use. Dispose it explicitly where the session ends or switches, as `leave` does in `src/ui/Workspace.tsx`.

- Do not reset a draft in an effect that runs when a page mounts: React runs it after the page is drawn and before handling a choice made in the meantime, so a fast first choice is undone. Drop the draft when the page closes (an effect cleanup) instead (T-754).

- Dates and times go through `src/time.ts`, which applies the display time zone. `tests/architecture.test.ts` fails on `Intl.DateTimeFormat`, `toLocaleDateString`, `toLocaleTimeString`, local `Date` getters such as `getHours`, and date `toLocaleString` anywhere else in `src/`, comments included.
- An `Enter` or `Escape` handler on a text field uses `useCompositionTracker` from `src/ui/KeyboardShortcuts.tsx`, not only `event.nativeEvent.isComposing`: WebKit fires `compositionend` before the `keydown` that confirms an IME candidate.

## Look

- No colored bar on the left edge (`border-l-*` in a color, `shadow-[inset_Npx_0_…]`) to mark a selected, unread, waiting or highlighted row or card: the owner reads it as generated-UI filler. Show the state with the surface (fill, a raised white row, a hairline ring), the weight or color of the text, an icon or a badge. A thin gray left rule stays for what is quoted or nested: Markdown block quotes, quoted replies, indented sub-lists.

## Tailwind v4

- `.inline-flex` overrides `.hidden`. To hide a button built from an `inline-flex` preset in `src/ui/bits.tsx` below a breakpoint, use `max-md:hidden` / `max-lg:hidden`, not `hidden md:inline-flex`.
- Keep header buttons, segmented bars, tab strips, composer buttons, `CHIP` and the unread badges compact on every screen size. Use `pointer-coarse:min-h-11` only for full-row list and menu items. Use `ICON_BUTTON_SM`, not `ICON_BUTTON` with `size-6`. Do not put `FIELD` on a compact `<Select>` trigger.
- `outline-none` with `focus-visible:outline-2` needs `outline-solid` as well, or no outline shows.
- Inputs on phones are at least 16px (`text-base`), or iOS zooms in on focus; `FIELD` already does `text-base sm:text-sm`.

## State and reads

- Key anything stored per channel (drafts, preferences) by the immutable `conversation.id`, never by the channel's name or target, which can change.
- A request that advances a read cursor (one without `peek=true`) runs only while its pane is on screen and `usePageVisible()` is true, so a collapsed pane or a background tab never marks anything read.

## Phones (`src/pwa/viewport.ts`, `src/index.css`, `src/ui/MobileBottomNav.tsx`)

- `html` and `body` stay at 100% of the layout viewport; `#root` and top-level fixed portals are placed with `--app-offset-top` and `--app-height`. These are set, with `data-keyboard-open="true"`, only while an editable element has focus (`isEditableElement`), the page is not pinch-zoomed, and `layoutHeight - visualHeight` is large; do not subtract `visualOffsetTop`. In every other state they are removed, so the layout falls back to `100dvh`: an iOS Home Screen app coming back to the foreground can report a stale viewport height. WebKit there also reports the new size late, so the values are read again over a few animation frames after `resize`.
- Below `lg` an open side pane hides the page beneath it with `display: none`, and WebKit resets every scroll list in that page to the top, sometimes a frame after it shows again. `useKeepScroll` in `WorkspacePanes` puts them back; a page that hides itself some other way needs the same. A message list restores its own position.
- On a phone, a page opened from Activity or the conversation list carries `pierBack` in its history state (`src/backTo.ts`); its back control goes back with `history.back()` instead of pushing the list again. Open such pages with `openFrom`, and give their back control `ReturningBackLink` or `currentPushedFrom()`.
- The bottom navigation (`[data-mobile-bottom-nav]`) hides while `html[data-keyboard-open="true"]`. Below `md`, padding for the home indicator comes from it; above, `<main>` and the sidebar use `md:pb-[var(--safe-bottom)]`.
