# Working in `packages/web`

Facts about the web client and its browser tests that CI or real devices enforce. Each one cost a failed check or a bug to learn. Repository-wide rules are in the root `AGENTS.md`.

## Browser tests (`tests/web*.test.ts`)

- Every suite uses the shared fixture in `tests/web/harness.ts` (`describeWeb`, `webTest`) and imports protocol types through `../packages/shared/src/protocol/index.ts`. `tests/browserSuiteBoundaries.test.ts` scans the raw text of each suite and fails on the string literals `"@pier/web"` and `"vite"` (even inside mock payloads), on `vite build`, `child_process`, `webkit.launch(` and `createPgliteDatabase(`.
- `tests/webMobileViewport.test.ts` has a cap on its cases and lines (see `tests/browserSuiteBoundaries.test.ts`). Put a new flow in the suite for its area, such as `tests/webRuns.test.ts`, or start a new `tests/web<Area>.test.ts`.
- The server sends `Content-Security-Policy: default-src 'self'` without `'unsafe-eval'`, so Playwright's `page.waitForFunction` fails with `EvalError`. Poll instead: `await expect.poll(() => page.evaluate(...)).toBe(...)`.
- An active service worker bypasses `page.route`. Create the context with `serviceWorkers: "block"` when a test routes requests.
- Locally, `pnpm exec playwright install webkit` once; the suites skip without WebKit.
- An error a page throws and nobody catches fails the test it came up in, even when everything the test looked for was there (`tests/web/pageErrors.ts`). A test that makes the page throw on purpose says so first: `web.pageErrors.expect(/words of the error/)`.
- A lazily loaded side pane (`LazySlot` with `pane`) opens as a loading shell with the same label and buttons, which the real pane replaces once its code arrives. A click pressed on the shell and released on its replacement does nothing: wait for something only the loaded pane shows before clicking in it (T-754).

## Bundle and assets

- `tests/webBundleBudget.test.ts` holds the first-screen budget: lazily loaded pages and panels must not be imported synchronously from the entry, no chunk may import the entry chunk back (shared code goes in a shared module; see `isSharedAppUiModule` in `src/pwa/webBundle.ts`), and it caps the bytes of the first load and the fonts the service worker precaches. One change may add 1,000 compressed bytes of JS and CSS to the first load; more needs a line in a commit message, `Size-Grows: first-load: <why>`. Read it before adding imports to the entry or new fonts.
- Run `tests/webMentions.test.ts` after changing `SHARED_APP_UI_MODULES`: adding `messages/mention.ts` and the modules that import it there moved them into another chunk and left every mention in a message unhighlighted, with no error (T-928).
- A new lazily loaded page or panel uses `createLazyComponent` with `<LazySlot resetKey={...}>` from `src/ui/LazySlot.tsx` (see `src/ui/LazyRoutes.tsx`, `src/ui/LazyPanels.tsx`), not bare `React.lazy`: a failed load would stay rejected, and the service worker relies on the slot to avoid reloading the page on `vite:preloadError`.
- Runtime brand icons in `src/agents/brands/` are copies of the runtime library's assets; `tests/runtimeBrands.test.ts` compares them byte for byte and checks every runtime has one. Update them together when a runtime is added or that library is upgraded.

## React

- `main.tsx` renders inside `<StrictMode>`, which runs effect cleanups once on mount while keeping the same `useState` value. Never dispose a store created with `useState(() => create...())` in `useEffect(() => () => store.dispose(), [store])`: it is disposed before first use. Dispose it explicitly where the session ends or switches, as `leave` does in `src/ui/Workspace.tsx`.

- Do not reset a draft in an effect that runs when a page mounts: React runs it after the page is drawn and before handling a choice made in the meantime, so a fast first choice is undone. Drop the draft when the page closes (an effect cleanup) instead (T-754).

- Dates and times go through `src/time.ts`, which applies the display time zone. `tests/architecture.test.ts` fails on `Intl.DateTimeFormat`, `toLocaleDateString`, `toLocaleTimeString`, local `Date` getters such as `getHours`, and date `toLocaleString` anywhere else in `src/`, comments included.
- An `Enter` or `Escape` handler on a text field uses `useCompositionTracker` from `src/ui/KeyboardShortcuts.tsx`, not only `event.nativeEvent.isComposing`: WebKit fires `compositionend` before the `keydown` that confirms an IME candidate.

## Look

- If your team has a UI owner, assign them all UI work, including the interface for a larger feature.
- **Use or extend the [Pier UI Kit](UI_KIT.md)** for every UI change. Start with its table of jobs, source examples and a similar screen. Keep data, actions and layout in the page. If a control is missing, extend the kit, add a working example and use it in the same PR. Name what you reused or extended when requesting UI review. Preserve hover, keyboard focus, selected and disabled states.
- Use theme variables from `src/index.css` (base) and `src/pixel/theme.css` (Pixel Pier) through Tailwind (`text-ink-900`) or CSS (`var(--color-ink-200)`). Keep `[data-theme=…]` selectors in theme stylesheets. Do not hard-code colors, define a separate palette or override shared controls in a page or component.
- **Red says one thing: this waits on the reader, or mentions them.** Use `text-you` for the words, mark and age of such a line, `bg-you text-on-you` for its count, `ANSWER_BUTTON` for what answers it and `QUESTION_BOX.yours` around the question. Color the words, not the row. **Amber says something went wrong, or that an action needs care**: `ALERT_TEXT`, `TONE.amber` and `DANGER_BUTTON`. A failure also keeps its cross and says so in words, since amber covers what is only stuck. What waits on someone else is neutral, and what is unread is blue. `tests/themeBoundaries.test.ts` rejects any other red.
- **The sidebar, the phone's conversation list and its bottom bar are the sky over the harbor.** Use `bg-sidebar` for their surface and `bg-sidebar-open` for what is open there, with no frame or shadow. Their `on-sky` class darkens the ink, signal, amber and working colors inside, because the usual ones are too faint on that blue: keep the usual Tailwind classes, and put `on-sky` on any new surface in that color. The desktop navigation rail stays dark in both schemes. The harbor takes only the space the list leaves, never the space behind rows. `tests/webSidebarColors.test.ts` holds every word there to 4.5:1.
- **Messages read as paragraphs at every width.** Use `MESSAGE_ROW` for the portrait, byline and text. Keep the name and time above the message and align replies and progress with its text. Leave space between speakers. When the same speaker continues, keep the time in the portrait's place and the text aligned. Put `New` on the first unread item. Separate messages with space and shade alternate table rows.
- In desktop channels, DMs and threads, keep messages and the composer left-aligned across the full pane, with no separate line length limit on prose (#pier-dogfooding:772, superseding T-550:10).
- Take font sizes, line heights and spacing from the scales in `tests/styleScale.ts`. `tests/styleBoundaries.test.ts` checks classes, stylesheets and inline styles, and names the file, line and value it rejects:
  - Font size: whole pixels from 10 to 18, and 20px (`text-xs` is 12px, `text-sm` 14px, otherwise `text-[13px]`).
  - Line height: 1, 1.25, 1.35, 1.375, 1.5 and 1.625 (`leading-none` to `leading-relaxed`), or 16, 18, 20 and 24px (`leading-4`, `leading-[18px]`, `leading-5`, `leading-6`).
  - Padding, margin and gap: 0, 1px, even pixels from 2 to 16, then 20, 24 and 32px (Tailwind's `0`, `px`, `0.5` to `4`, `5`, `6` and `8`). `auto` and a step plus the phone's safe-area inset also pass.
  - To add a step, first try the neighboring steps on the page. If neither works, add the value to the scale in the same PR, say why in the PR, and get the UI reviewer's agreement there.
- Give controls only width, margins and placement. Keep native elements and use presets directly on them. The required `check` rejects new page styling on buttons and fields even when the page uses no preset and every value is on scale. This comparison uses the target branch directly. There is no list to add to. From the repository root run `pnpm exec vitest run tests/styleBoundaries.test.ts tests/themeBoundaries.test.ts`. See [what the checks cover](UI_KIT.md#checks-and-review).
- `tests/styleExceptions.ts` lists what the page already had off the scales or on shared controls when the check came in. Only remove entries: delete an entry when its use goes away. The test also scans the target branch and rejects any value that is new, changed or used more often in a file, even when it is added to the list. A file moved with `git mv` keeps its entries.
- No colored bar on the left edge (`border-l-*` in a color, `shadow-[inset_Npx_0_…]`) to mark a selected, unread, waiting or highlighted row or card: the owner reads it as generated-UI filler. Show the state with the surface (fill, a raised white row, a hairline ring), the weight or color of the text, an icon or a badge. A thin gray left rule stays for what is quoted or nested: Markdown block quotes, quoted replies, indented sub-lists.
- Compare screenshots of the same scene before and after each UI change on desktop and phone, in Pixel Pier’s light and dark modes. Capture the full viewport, including the desktop sidebar, navigation and neighboring content. Check that text weight, dividers, badges and buttons fit the surrounding visual hierarchy. Add close-ups only as a supplement.
- For screenshots with sample data, run `pnpm snap <route> --out <dir>` with a separate directory for each revision. For a Pier Task, upload the comparisons with `pier attach` and post the returned Markdown in the Task. Keep private workspace content out of public PRs.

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
