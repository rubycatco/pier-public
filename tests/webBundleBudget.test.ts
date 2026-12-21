/**
 * CI guard on the web entry bundle size, vendor/lazy split boundaries,
 * and Service Worker precached font subsets (T-265).
 *
 * Uses the shared production build produced once by `tests/web/build.ts`.
 */

import { access, readdir, readFile, stat } from "node:fs/promises";
import { basename, join } from "node:path";

import { describe, expect, inject, it } from "vitest";

import {
  evaluateBundleBudget,
  parseEntryScriptsFromHtml,
  parsePrecacheManifestFromSw,
  shouldPrecompressPath,
  type BundleBudgetLimits,
} from "../packages/web/src/pwa/webBundle.ts";

/**
 * Raw and precompressed Brotli-11 byte budgets for the channel-page initial load and SW font precache.
 * Keep roughly 15-30% headroom above the measured split bundle so accidental eager imports,
 * missing precompression, or non-Latin font precaching fail CI right away.
 */
const WEB_BUNDLE_BUDGET: BundleBudgetLimits = {
  maxEntryScriptBytes: 200_000,
  // Main measured 45,481 bytes on 2026-12-14; a change only to lazy chunks renames their hashes in the entry and
  // moved it by about 25 bytes either way (T-751), so the cap keeps room for that noise. The sign-in form's
  // two-factor code step (T-748) added about 790 bytes: 46,269 measured.
  maxEntryScriptBrotliBytes: 46_500,
  // Main measured 1,338,300 and 359,772 (Brotli) on 2026-12-14; the sign-in page's Forgot password? entry and the
  // emailed links' lazy page (T-750) added about 1,830 and 400: 1,340,128 and 360,167 measured. Main measured 360,558
  // (Brotli) on 2026-12-15; the agent settings form shared by Manage and the lazy details pane (T-840) added 113 bytes
  // of chunk names, no eager code: 360,671 measured. Main measured 1,341,701 and 360,581 on 2026-12-15; the Doc
  // comment draft store that signing out clears (T-721) added about 1,030 and 230: 1,342,731 and 360,808 measured.
  // A renamed agent's old handles in avatars, mentions, refs and the DM route (T-752) added 1,630 and 563: 1,344,361
  // and 361,371 measured.
  // A phone side pane's header moving its chips and buttons into a More menu (T-853) added 1,929 and 605: 1,346,290
  // and 361,976 measured.
  // The Board's hand-off rule and Back later fold under Waiting (T-891, D-166) added 747 and 169: 1,347,037 and
  // 362,145 measured; the fold's wording for a wake's rule stays in a lazy chunk.
  // Main measured 1,347,896 and 362,398 on 2026-12-15 (after #502), over the caps above; a Task from a Doc's line
  // (T-897) added 149 and 157, the fence step that Doc headings and the passage code share: 1,348,045 and 362,555
  // measured. The rest stays in lazy chunks.
  // The Board's By work route (`#/board?by=work`, kept when a Task opens beside it; T-892, D-166) added about 224
  // and 190; the view itself is lazy.
  // A channel's `Chat | Board | Docs` switch in its header and the `home=` of `#/board` and `#/docs` (T-913) added
  // about 970 and 450 (a line of its own on a phone): 1,349,240 and 363,003 measured; the Board and Docs headings
  // stay in lazy chunks.
  // One short row per pull request in a Task's timeline, with its merge and live build, and short housekeeping events
  // (T-919, D-173 ②④) added about 2,570 and 590: 1,351,813 and 363,589 measured; the timeline is on the first page.
  // A Task's ask showing its answer, both times and how it ended, with a one-line pointer from a later answer (T-914),
  // added 5,012 and 1,012: 1,356,825 and 364,601 measured. It draws rows of the message list itself, which cannot wait
  // for a lazy chunk without the list jumping.
  // Main measured 1,356,434 and 364,594 on 2026-12-16; Lucide icons in place of the hand-drawn ones (T-923) added
  // 8,923 and 2,648: 1,365,357 and 367,242 measured. Each icon is a small module with its shapes as data, drawn by
  // lucide-react's shared component, and the sidebar, headers and composer show them on the first screen.
  // Main measured 1,365,436 and 367,269 after T-926. Avatars under one's latest message saying which agents have it,
  // and which are thinking about it (T-929), added 2,795 and 788: 1,368,231 and 368,057 measured. They are part of a
  // message row, which cannot wait for a lazy chunk without the list jumping; the transcript they open is lazy.
  // A small avatar in place of the `@` wherever the message list, its Task rows and mentions name someone (T-928)
  // added 2,048 and 1,145: 1,370,279 and 369,202 measured. The list draws those rows itself, so it cannot be lazy.
  // Its module stays out of the shared-ui chunk: listing it and `messages/mention.ts` there left every mention
  // in a message unhighlighted (`tests/webMentions.test.ts`).
  // A return set and a Task needed first, paired with how each ended (T-920), added 8,490 and 2,037: 1,378,769 and
  // 371,239 measured. They are rows of the message list like T-914's asks; their row module stays in shared-ui with it.
  // The receipt avatars' check mark once received and spinner while thinking, in place of the pulsing ring (T-934),
  // added about 870 and 220; they are drawn in the same message row.
  // Main measured 1,379,984 and 371,530 on 2026-12-16. An answered or replaced ask dropping its `→ waiting` (T-936)
  // added 132 and 134: 1,380,116 and 371,664 measured. It is the same message row.
  // A Task's ending on a row of its own in the conversation it was asked in, its earlier rows folded into it and how
  // long after its creation it ended, and the result's first line on a Task page's folded closing row (T-938), added
  // about 760 and 75: 1,380,876 and 371,739 measured. It is the same message list.
  // A called agent at work in the message's thread spinning on its receipt avatar, and the working line under the
  // message leaving it out (T-948), added 837 and 217: 1,381,713 and 371,956 measured. It is the same message row.
  // Phone channel bylines, cancellation details and named member removals (T-1003) added about 4,590 bytes and
  // 1,220 compressed: 1,386,307 and 373,173 measured. The message list draws these rows on the first screen.
  // A Task whose agent just went quiet waits for Pier's check-in before the Board says nobody is on it (T-1021): main
  // measured 373,271 compressed, this 373,460. The Board's cards are read by the Activity list on the first screen.
  // A request to the owner asked in a message, its state and the owner's buttons under it (T-1027), added about
  // 3,230 and 740 with the Board badge counting them: 1,389,540 measured in CI. It is the same message row; the
  // Board's list of them stays lazy.
  // Reading whose move a Task is once, in @pier/shared, for the cards the Activity list reads too (T-1028), and the desk
  // drawing requests in messages under its own Waiting on you: 1,390,360 measured.
  // The message list and sidebar need to recognize 36 more saved portrait IDs (T-1048). The totals rose from
  // 1,390,360 and 374,375 to 1,390,910 and 374,488. The picker and labels stay lazy. The cached CSS holds the art.
  // What Tasks reported in a thread, shown and read on its reply bar and its Activity row (T-1051), added about 4,330
  // and 1,220: 1,395,242 and 375,709 measured. Both are on the first screen, and a line that came later from a lazy
  // chunk would make the message list jump.
  // Whether an agent started anything with `pier bg` here, and the request for its output (T-1055), added about 620 and
  // 90: 1,395,864 and 375,796 measured. The strip that shows it is lazy, loaded only where something was started.
  // The receipt hint when no agent woke (T-1101) is part of the first message list. Its trace check and the
  // avatars that still show work in progress took the compressed total from 375,854 to 376,339 bytes.
  // One count of what waits on the owner, approval requests in messages as Activity rows of their own, and each row's
  // own identity for focus and stepping (T-1186, #619) added about 1,620 and 531 to main's 1,392,809 and 376,061:
  // 1,394,429 and 376,592 measured. Activity is on the first screen. Its web half (#628) drops the chime's message
  // peek and comes to 376,036 with it.
  // Saying why each read is made (T-1351: the cause of every live refresh, sent in a header and logged on slow reads)
  // is part of live sync, which the first screen runs: main's 376,534 became 376,929. Merged after #640 (376,713) with
  // its follow-up causes it measured 377,469; leaving the server's list of causes out of the bundle brings it to 377,193.
  // T-1383 includes the blocking appearance script (725 bytes, 322 compressed) in both totals. Together with
  // the live scheme for controls and previews, main's 1,395,363 and 377,295 became 1,397,059 and 378,012.
  maxInitialJsTotalBytes: 1_397_800,
  maxInitialJsBrotliBytes: 378_150,
  // Only the two Latin weights of DM Mono are precached. Inter loads when the workspace opens.
  expectedPrecachedFontCount: 2,
  maxPrecachedFontBytes: 200_000,
};

const REQUIRED_PRELOADED_PREFIXES = [
  "/assets/vendor-react-",
  "/assets/vendor-ui-",
  "/assets/vendor-query-",
  "/assets/vendor-markdown-",
  "/assets/shared-ui-",
] as const;

const FORBIDDEN_INITIAL_CHUNK_PREFIXES = [
  "/assets/DocEditor-",
  "/assets/DocPage-",
  "/assets/Docs-",
  "/assets/Settings-",
  "/assets/Manage-",
  "/assets/ManageUsage-",
  "/assets/Board-",
  "/assets/Runs-",
  "/assets/Search-",
  "/assets/AgentDetails-",
  "/assets/ChannelDetailsPane-",
  "/assets/TaskPane-",
  "/assets/TaskPanel-",
  "/assets/CommandPalette-",
  "/assets/NewTaskDialog-",
  "/assets/MobileSidebarReorder-",
] as const;

describe("web bundle size and SW font precache budget", () => {
  it("keeps the channel-page entry JS, total initial JS, and SW precached fonts within CI limits", async () => {
    const distDir = inject("webBuild");
    const html = await readFile(join(distDir, "index.html"), "utf8");
    const { entryScript, preloadedScripts } = parseEntryScriptsFromHtml(html);
    expect(html).toContain('<script src="/appearance.js"></script>');
    const initialJsPaths = ["/appearance.js", entryScript, ...preloadedScripts];

    const entryScriptBytes = (await stat(join(distDir, entryScript.slice(1)))).size;
    const entryScriptBrotliBytes = (await stat(join(distDir, `${entryScript.slice(1)}.br`))).size;
    let initialJsTotalBytes = 0;
    let initialJsBrotliBytes = 0;
    for (const scriptPath of initialJsPaths) {
      const rawSize = (await stat(join(distDir, scriptPath.slice(1)))).size;
      const brSize = (await stat(join(distDir, `${scriptPath.slice(1)}.br`))).size;
      const gzSize = (await stat(join(distDir, `${scriptPath.slice(1)}.gz`))).size;
      expect(brSize, `${scriptPath}.br should be smaller than raw`).toBeLessThan(rawSize);
      expect(gzSize, `${scriptPath}.gz should be smaller than raw`).toBeLessThan(rawSize);
      initialJsTotalBytes += rawSize;
      initialJsBrotliBytes += brSize;
    }

    // Core shell entry files (`index.html` and `sw.js`) are also precompressed.
    for (const shellFile of ["index.html", "sw.js"]) {
      const rawSize = (await stat(join(distDir, shellFile))).size;
      const brSize = (await stat(join(distDir, `${shellFile}.br`))).size;
      const gzSize = (await stat(join(distDir, `${shellFile}.gz`))).size;
      expect(brSize, `${shellFile}.br should be smaller than raw`).toBeLessThan(rawSize);
      expect(gzSize, `${shellFile}.gz should be smaller than raw`).toBeLessThan(rawSize);
    }

    const swCode = await readFile(join(distDir, "sw.js"), "utf8");
    const manifest = parsePrecacheManifestFromSw(swCode);
    expect(manifest).toContain("/appearance.js");
    const precachedFonts: { readonly path: string; readonly bytes: number }[] = [];
    for (const assetPath of manifest) {
      expect(assetPath, "SW precache manifest must never include .br/.gz sidecars").not.toMatch(/\.(?:br|gz)$/i);
      const fullPath = join(distDir, assetPath.slice(1));
      await access(fullPath);
      if (assetPath.endsWith(".woff2")) {
        precachedFonts.push({ path: assetPath, bytes: (await stat(fullPath)).size });
        await expect(access(`${fullPath}.br`)).rejects.toThrow();
        await expect(access(`${fullPath}.gz`)).rejects.toThrow();
      } else if (shouldPrecompressPath(assetPath)) {
        const rawSize = (await stat(fullPath)).size;
        const brSize = (await stat(`${fullPath}.br`)).size;
        const gzSize = (await stat(`${fullPath}.gz`)).size;
        expect(brSize, `${assetPath}.br should be smaller than raw`).toBeLessThan(rawSize);
        expect(gzSize, `${assetPath}.gz should be smaller than raw`).toBeLessThan(rawSize);
      }
    }

    expect(
      evaluateBundleBudget(
        {
          entryScriptPath: entryScript,
          entryScriptBytes,
          entryScriptBrotliBytes,
          initialJsPaths,
          initialJsTotalBytes,
          initialJsBrotliBytes,
          precachedFonts,
        },
        WEB_BUNDLE_BUDGET,
      ),
    ).toEqual([]);

    for (const prefix of REQUIRED_PRELOADED_PREFIXES) {
      expect(
        preloadedScripts.some((path) => path.startsWith(prefix)),
        `Expected ${prefix}*.js in index.html modulepreload list`,
      ).toBe(true);
    }

    for (const prefix of FORBIDDEN_INITIAL_CHUNK_PREFIXES) {
      expect(
        initialJsPaths.some((path) => path.startsWith(prefix)),
        `Lazy chunk ${prefix}*.js must not be eagerly loaded by index.html`,
      ).toBe(false);
    }

    // No other emitted chunk may reference the entry script, otherwise editing one lazy page or
    // Conversation cascades a new hash across unrelated lazy chunks.
    const entryBase = basename(entryScript);
    const assetFiles = (await readdir(join(distDir, "assets"))).filter(
      (name) => name.endsWith(".js") && name !== entryBase,
    );
    const entryImporters: string[] = [];
    for (const file of assetFiles) {
      const code = await readFile(join(distDir, "assets", file), "utf8");
      if (code.includes(entryBase)) entryImporters.push(file);
      // Shared UI reads session constants during initialization, so session must never import it back.
      if (file.startsWith("session-")) expect(code).not.toContain("./shared-ui-");
    }
    expect(entryImporters, `Chunks importing ${entryBase} break cache isolation`).toEqual([]);
  });

  it("leaves the UI Kit's samples (packages/web/kit.html, T-1250) to the dev server", async () => {
    const distDir = inject("webBuild");
    await expect(access(join(distDir, "kit.html"))).rejects.toThrow();
    for (const file of await readdir(join(distDir, "assets"))) {
      if (!/\.(?:js|css|html)$/.test(file)) continue;
      expect(await readFile(join(distDir, "assets", file), "utf8"), `${file} holds a UI Kit sample`).not.toContain("data-kit-sample");
    }
  });
});
