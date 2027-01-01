/**
 * Pure build-time classification and budget rules for `@pier/web`:
 * - which built files enter the Service Worker precache manifest (filtering fonts to Latin only),
 * - how third-party dependencies split into long-lived vendor chunks,
 * - parsing `index.html` and `sw.js` to verify bundle size and font budgets in CI.
 */

const ROOT_SHELL_FILE = /\.(?:html|webmanifest|svg|png|ico)$/i;
const ASSET_CODE_FILE = /\.(?:js|css)$/i;
const PRECOMPRESSIBLE_FILE = /\.(?:js|css|html|svg|webmanifest|json)$/i;

/**
 * Fontsource emits `/assets/<family>-<subset>-<weight|wght>-<style>-<hash>.woff2`.
 * Match only the exact `latin` subset (followed by a numeric weight or `wght`), never `latin-ext`,
 * `cyrillic`, `cyrillic-ext`, `greek`, or `vietnamese`.
 */
const LATIN_WOFF2_ASSET = /^\/assets\/[a-z0-9-]+-latin-(?:\d+|wght)-(?:normal|italic)-[^/]+\.woff2$/i;

const REACT_PACKAGES: ReadonlySet<string> = new Set([
  "react",
  "react-dom",
  "scheduler",
  "use-sync-external-store",
]);

const UI_PACKAGES: ReadonlySet<string> = new Set([
  "@base-ui/react",
  "@base-ui/utils",
  "@floating-ui/core",
  "@floating-ui/dom",
  "@floating-ui/react-dom",
  "@floating-ui/utils",
  "tabbable",
]);

/** What only the Kit's `Select` and `SuggestInput` need of Base UI (`@pier/design/kitSelect`): no first screen shows either. */
const LATER_UI_PARTS = /\/@base-ui\/react\/(?:autocomplete|combobox|select)\//;

const QUERY_PACKAGES: ReadonlySet<string> = new Set([
  "@tanstack/react-query",
  "@tanstack/query-core",
]);

const MARKDOWN_EXACT_PACKAGES: ReadonlySet<string> = new Set([
  "@ungap/structured-clone",
  "bail",
  "ccount",
  "character-entities",
  "character-entities-html4",
  "character-entities-legacy",
  "character-reference-invalid",
  "comma-separated-tokens",
  "decode-named-character-reference",
  "devlop",
  "escape-string-regexp",
  "estree-util-is-identifier-name",
  "extend",
  "html-url-attributes",
  "html-void-elements",
  "inline-style-parser",
  "is-alphabetical",
  "is-alphanumerical",
  "is-decimal",
  "is-hexadecimal",
  "is-plain-obj",
  "longest-streak",
  "markdown-table",
  "parse-entities",
  "property-information",
  "react-markdown",
  "space-separated-tokens",
  "stringify-entities",
  "style-to-js",
  "style-to-object",
  "trim-lines",
  "trough",
  "unified",
  "zwitch",
]);

const MARKDOWN_PREFIXES = [
  "remark-",
  "rehype-",
  "micromark",
  "mdast-",
  "hast-",
  "unist-",
  "vfile",
] as const;

/**
 * True when a web-root-relative path from `packages/web/dist` belongs in `PIER_SW_MANIFEST`.
 * Keeps all built JS/CSS chunks and root shell icons/manifest for offline and cross-deploy
 * resilience, while restricting precached WOFF2 fonts strictly to the `latin` subset.
 */
export function shouldPrecacheShellPath(webPath: string): boolean {
  if (!webPath.startsWith("/") || webPath === "/sw.js") return false;
  if (webPath === "/appearance.js") return true;
  if (webPath.startsWith("/assets/")) {
    return ASSET_CODE_FILE.test(webPath) || LATIN_WOFF2_ASSET.test(webPath);
  }
  return !webPath.slice(1).includes("/") && ROOT_SHELL_FILE.test(webPath);
}

/**
 * True when a built static asset should emit precompressed `.br` and `.gz` sidecars.
 * Already-compressed binary formats (`.woff2`, `.png`, `.ico`) and sidecars themselves are skipped.
 */
export function shouldPrecompressPath(webPath: string): boolean {
  return webPath.startsWith("/") && PRECOMPRESSIBLE_FILE.test(webPath);
}

/** Extracts the npm package name (including `@scope/`) from the last `node_modules/` segment of `moduleId`. */
export function packageNameFromModuleId(moduleId: string): string | null {
  const normalized = moduleId.replaceAll("\\", "/");
  const marker = "/node_modules/";
  const index = normalized.lastIndexOf(marker);
  if (index === -1) return null;
  const rest = normalized.slice(index + marker.length);
  const parts = rest.split("/");
  const first = parts[0];
  if (first === undefined || first === "" || first === ".pnpm") return null;
  if (first.startsWith("@")) {
    const second = parts[1];
    return second !== undefined && second !== "" ? `${first}/${second}` : null;
  }
  return first;
}

/**
 * Shared application modules used by both the primary entry (`Conversation` / `Activity`)
 * and lazy-loaded routes/panels. Grouping them into a dedicated chunk with
 * `includeDependenciesRecursively: false` ensures no lazy route imports from `index-*.js`,
 * so editing `Conversation` or one lazy page never invalidates unrelated lazy chunks.
 * Leave session dependencies (queryRefresh, receipts, taskReports, threadInbox, mergedPrs and the protocol's tldr)
 * to the bundler. Pulling any of them into shared-ui creates a cycle that can read the session's
 * routes and board filters before they initialize.
 * Leave what `bits.tsx` of `packages/design` imports to the bundler too. Its presets are read while shared-ui loads, so
 * with one of its imports in shared-ui, whichever chunk the entry names first decides whether the page opens (T-1974).
 */
const SHARED_APP_UI_MODULES: ReadonlySet<string> = new Set([
  // Keep shared panel constants out of a separate chunk too small for gzip.
  "packages/shared/src/protocol/panels.ts",
  "packages/design/src/brand.tsx",
  "packages/design/src/kit.tsx",
  "packages/design/src/wordmarkMorse.ts",
  "packages/web/src/agents/agentDetails.ts",
  "packages/web/src/agents/agentUsage.ts",
  "packages/web/src/api/signIn.ts",
  "packages/web/src/appearance.ts",
  "packages/web/src/channels/channelAddress.ts",
  "packages/web/src/channels/channelDetails.ts",
  "packages/web/src/docs/docChangeLine.ts",
  "packages/web/src/docs/docCommentDrafts.ts",
  "packages/web/src/docs/docDraftStore.ts",
  "packages/web/src/docs/newDocDrafts.ts",
  "packages/web/src/draftStorage.ts",
  "packages/web/src/fileSize.ts",
  "packages/web/src/kept/kept.ts",
  "packages/web/src/manage/cliInstall.ts",
  "packages/web/src/messages/docReview.ts",
  "packages/web/src/messages/draftFiles.ts",
  "packages/web/src/messages/drafts.ts",
  "packages/web/src/messages/imagePreview.ts",
  "packages/web/src/messages/listEnd.ts",
  "packages/web/src/messages/messageRef.ts",
  "packages/web/src/messages/ownerRequests.ts",
  "packages/web/src/messages/paintGroups.ts",
  "packages/web/src/messages/receiptWaits.ts",
  "packages/web/src/messages/refExcerpt.ts",
  "packages/web/src/messages/refPreview.ts",
  "packages/web/src/messages/repoPullLine.ts",
  "packages/web/src/messages/sendAttempt.ts",
  "packages/web/src/messages/sendPreview.ts",
  "packages/web/src/messages/stayAtEnd.ts",
  "packages/web/src/messages/threadPreviews.ts",
  "packages/web/src/messages/threadSignals.ts",
  "packages/web/src/messages/threadTopic.ts",
  "packages/web/src/messages/tldrFold.ts",
  "packages/web/src/messages/unreadThreadQueue.ts",
  "packages/web/src/messages/unseen.ts",
  "packages/web/src/mobileSidebar.ts",
  "packages/web/src/paneResize.ts",
  "packages/web/src/paneRoute.ts",
  "packages/web/src/panels/livePanels.ts",
  "packages/web/src/pwa/lazyChunk.ts",
  "packages/web/src/pwa/pushBinding.ts",
  "packages/web/src/pwa/pushSettings.ts",
  "packages/web/src/recentPlaces.ts",
  "packages/web/src/sidePane.ts",
  "packages/web/src/tasks/approval.ts",
  "packages/web/src/tasks/ball.ts",
  "packages/web/src/tasks/shortLine.ts",
  "packages/web/src/tasks/stillControls.ts",
  "packages/web/src/tasks/taskFormDrafts.ts",
  "packages/web/src/tasks/taskLine.ts",
  "packages/web/src/tasks/waitingOptions.ts",
  "packages/web/src/usage/conversationUsage.ts",
  "packages/web/src/ui/AboveComposer.tsx",
  "packages/web/src/ui/Avatar.tsx",
  "packages/web/src/ui/BusyWaitNote.tsx",
  "packages/web/src/ui/ChannelViewSwitch.tsx",
  "packages/web/src/ui/Composer.tsx",
  "packages/web/src/ui/ConversationUsage.tsx",
  "packages/web/src/ui/cursorLine.ts",
  "packages/web/src/ui/DiscussionDocLink.tsx",
  "packages/web/src/ui/DocChangeLines.tsx",
  "packages/web/src/ui/DraftFiles.tsx",
  "packages/web/src/ui/decisionContextOpen.tsx",
  "packages/web/src/ui/FollowUpRow.tsx",
  "packages/web/src/ui/ImagePreview.tsx",
  "packages/web/src/ui/InsetRow.tsx",
  "packages/web/src/ui/KeptPart.tsx",
  "packages/web/src/ui/LazyPanels.tsx",
  "packages/web/src/ui/LazySlot.tsx",
  "packages/web/src/ui/listRows.ts",
  "packages/web/src/ui/longReplyPaint.ts",
  "packages/web/src/ui/Mentions.tsx",
  "packages/web/src/ui/MessageBody.tsx",
  "packages/web/src/ui/MessageList.tsx",
  "packages/web/src/ui/NextUnread.tsx",
  "packages/web/src/ui/PageSky.tsx",
  "packages/web/src/ui/PaneContext.ts",
  "packages/web/src/ui/PanelRow.tsx",
  "packages/web/src/ui/ReceiptAvatars.tsx",
  "packages/web/src/ui/RefStub.tsx",
  "packages/web/src/ui/References.tsx",
  "packages/web/src/ui/ReleaseRows.tsx",
  "packages/web/src/ui/RequestCard.tsx",
  "packages/web/src/ui/RequestText.tsx",
  "packages/web/src/ui/ResizeHandle.tsx",
  "packages/web/src/ui/ReplyBar.tsx",
  "packages/web/src/ui/ReturningBackLink.tsx",
  "packages/web/src/ui/rowThread.ts",
  "packages/web/src/ui/RuntimeIcon.tsx",
  "packages/web/src/ui/sameValue.ts",
  "packages/web/src/ui/ShortTaskLines.tsx",
  "packages/web/src/ui/SidePane.tsx",
  "packages/web/src/ui/SidebarOrder.tsx",
  "packages/web/src/ui/SidebarSection.tsx",
  "packages/web/src/ui/SkyStrip.tsx",
  "packages/web/src/ui/StopButton.tsx",
  "packages/web/src/ui/TaskLink.tsx",
  "packages/web/src/ui/TaskReports.tsx",
  "packages/web/src/ui/TaskStatusText.tsx",
  "packages/web/src/ui/TaskUpdates.tsx",
  "packages/web/src/ui/WaitingOptions.tsx",
  "packages/web/src/ui/Wakes.tsx",
  "packages/web/src/ui/Who.tsx",
  "packages/web/src/ui/announce.ts",
  "packages/web/src/ui/askDraft.ts",
  "packages/web/src/ui/docMounts.ts",
  "packages/web/src/ui/focusMessage.ts",
  "packages/web/src/ui/pageIntents.ts",
  "packages/web/src/ui/requestGuard.ts",
  "packages/web/src/ui/stayAtEnd.ts",
  "packages/web/src/ui/useImageZoom.ts",
  "packages/web/src/ui/useKeepScroll.ts",
  "packages/web/src/ui/useLiveWork.ts",
  "packages/web/src/ui/useRepaint.ts",
  "packages/web/src/ui/useSortableList.ts",
  "packages/web/src/ui/useThreadPreviews.ts",
  "packages/web/src/windowSky.ts",
]);

/**
 * Maps eager third-party dependencies to stable vendor chunk names for Vite 8 Rolldown
 * `codeSplitting.groups`. Returns `null` for application code and lazy-only libraries
 * (CodeMirror / Lezer and Pele) so they remain inside their own lazy chunks.
 */
export function vendorChunkName(moduleId: string): string | null {
  const pkg = packageNameFromModuleId(moduleId);
  if (pkg === null) return null;
  if (REACT_PACKAGES.has(pkg)) return "vendor-react";
  if (UI_PACKAGES.has(pkg)) return LATER_UI_PARTS.test(moduleId.replaceAll("\\", "/")) ? "vendor-select" : "vendor-ui";
  if (QUERY_PACKAGES.has(pkg)) return "vendor-query";
  if (MARKDOWN_EXACT_PACKAGES.has(pkg) || MARKDOWN_PREFIXES.some((prefix) => pkg.startsWith(prefix))) {
    return "vendor-markdown";
  }
  return null;
}

/**
 * True for cross-route shared UI primitives imported by both the primary entry
 * (`Conversation`) and lazy routes/panels. Placing them in a dedicated chunk with
 * `includeDependenciesRecursively: false` stops `index-*.js` hash changes (for
 * example when one lazy route changes) from cascading into every other lazy route.
 */
export function isSharedAppUiModule(moduleId: string): boolean {
  const normalized = moduleId.replaceAll("\\", "/");
  const idx = normalized.lastIndexOf("packages/");
  return idx !== -1 && SHARED_APP_UI_MODULES.has(normalized.slice(idx));
}

export interface EntryHtmlScripts {
  readonly entryScript: string;
  readonly preloadedScripts: readonly string[];
  readonly stylesheets: readonly string[];
}

/** Extracts the module entry script, the `rel="modulepreload"` JS paths and the stylesheets from built `index.html`. */
export function parseEntryScriptsFromHtml(html: string): EntryHtmlScripts {
  const entryMatch = /<script\b[^>]*\btype="module"[^>]*\bsrc="(\/assets\/[^"]+\.js)"[^>]*>/i.exec(html);
  if (entryMatch?.[1] === undefined) {
    throw new Error("Could not locate module entry script in index.html.");
  }
  const preloadedScripts: string[] = [];
  const preloadPattern = /<link\b[^>]*\brel="modulepreload"[^>]*\bhref="(\/assets\/[^"]+\.js)"[^>]*>/gi;
  for (const match of html.matchAll(preloadPattern)) {
    const href = match[1];
    if (href !== undefined) preloadedScripts.push(href);
  }
  const stylesheets = [...html.matchAll(/<link\b[^>]*\brel="stylesheet"[^>]*\bhref="(\/assets\/[^"]+\.css)"[^>]*>/gi)].map((match) => match[1]!);
  return {
    entryScript: entryMatch[1],
    preloadedScripts,
    stylesheets,
  };
}

/** Extracts the embedded `PIER_SW_MANIFEST` path list from the built `sw.js` bundle. */
export function parsePrecacheManifestFromSw(swCode: string): readonly string[] {
  const splitMatch = /[`'"]([^`'"]*\/manifest\.webmanifest[^`'"]*)[`'"]\.split\(\s*[`'"],[`'"]\s*\)/.exec(swCode);
  if (splitMatch?.[1] !== undefined) {
    return splitMatch[1].split(",").filter((entry) => entry.length > 0);
  }
  const arrayMatch = /\[(?:\s*"\/[^"]+"\s*,)*\s*"\/manifest\.webmanifest"(?:\s*,\s*"\/[^"]+")*\s*\]/.exec(swCode);
  if (arrayMatch?.[0] !== undefined) {
    return JSON.parse(arrayMatch[0]) as string[];
  }
  throw new Error("Could not locate precache manifest array in sw.js.");
}

export interface BundleBudgetMeasurement {
  readonly entryScriptPath: string;
  readonly entryScriptBytes: number;
  readonly entryScriptBrotliBytes?: number | undefined;
  readonly initialJsPaths: readonly string[];
  readonly initialJsTotalBytes: number;
  readonly initialJsBrotliBytes?: number | undefined;
  readonly initialCssTotalBytes?: number | undefined;
  readonly initialCssBrotliBytes?: number | undefined;
  readonly precachedFonts: readonly { readonly path: string; readonly bytes: number }[];
}

export interface BundleBudgetLimits {
  readonly maxEntryScriptBytes: number;
  readonly maxEntryScriptBrotliBytes?: number | undefined;
  readonly maxInitialJsTotalBytes: number;
  readonly maxInitialJsBrotliBytes?: number | undefined;
  readonly maxInitialCssTotalBytes?: number | undefined;
  readonly maxInitialCssBrotliBytes?: number | undefined;
  readonly expectedPrecachedFontCount: number;
  readonly maxPrecachedFontBytes: number;
}

/** Evaluates measured bundle outputs against configured CI ceilings and font-subset invariants. */
export function evaluateBundleBudget(
  measurement: BundleBudgetMeasurement,
  limits: BundleBudgetLimits,
): readonly string[] {
  const violations: string[] = [];

  if (measurement.entryScriptBytes > limits.maxEntryScriptBytes) {
    violations.push(
      `Entry script ${measurement.entryScriptPath} is ${measurement.entryScriptBytes} bytes, exceeding the ${limits.maxEntryScriptBytes}-byte budget.`,
    );
  }

  if (
    limits.maxEntryScriptBrotliBytes !== undefined &&
    measurement.entryScriptBrotliBytes !== undefined &&
    measurement.entryScriptBrotliBytes > limits.maxEntryScriptBrotliBytes
  ) {
    violations.push(
      `Precompressed entry script ${measurement.entryScriptPath}.br is ${measurement.entryScriptBrotliBytes} bytes, exceeding the ${limits.maxEntryScriptBrotliBytes}-byte budget.`,
    );
  }

  if (measurement.initialJsTotalBytes > limits.maxInitialJsTotalBytes) {
    violations.push(
      `Initial channel-page JS (${measurement.initialJsPaths.length} scripts: ${measurement.initialJsPaths.join(", ")}) is ${measurement.initialJsTotalBytes} bytes, exceeding the ${limits.maxInitialJsTotalBytes}-byte budget.`,
    );
  }

  if (
    limits.maxInitialJsBrotliBytes !== undefined &&
    measurement.initialJsBrotliBytes !== undefined &&
    measurement.initialJsBrotliBytes > limits.maxInitialJsBrotliBytes
  ) {
    violations.push(
      `Precompressed initial channel-page JS (${measurement.initialJsPaths.length} scripts) is ${measurement.initialJsBrotliBytes} bytes, exceeding the ${limits.maxInitialJsBrotliBytes}-byte budget.`,
    );
  }

  for (const [what, bytes, max] of [
    ["Initial channel-page CSS", measurement.initialCssTotalBytes, limits.maxInitialCssTotalBytes],
    ["Precompressed initial channel-page CSS", measurement.initialCssBrotliBytes, limits.maxInitialCssBrotliBytes],
  ] as const) {
    if (max !== undefined && bytes !== undefined && bytes > max) violations.push(`${what} is ${bytes} bytes, exceeding the ${max}-byte budget.`);
  }

  if (measurement.precachedFonts.length !== limits.expectedPrecachedFontCount) {
    violations.push(
      `SW precache manifest contains ${measurement.precachedFonts.length} font file(s) (expected ${limits.expectedPrecachedFontCount}): ${measurement.precachedFonts.map((font) => font.path).join(", ")}.`,
    );
  }

  let fontBytes = 0;
  for (const font of measurement.precachedFonts) {
    fontBytes += font.bytes;
    if (!LATIN_WOFF2_ASSET.test(font.path)) {
      violations.push(`Non-Latin font entered SW precache manifest: ${font.path}.`);
    }
  }

  if (fontBytes > limits.maxPrecachedFontBytes) {
    violations.push(
      `SW precached fonts total ${fontBytes} bytes, exceeding the ${limits.maxPrecachedFontBytes}-byte budget.`,
    );
  }

  return violations;
}
