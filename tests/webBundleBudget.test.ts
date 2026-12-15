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
  // emailed links' lazy page (T-750) added about 1,830 and 400: 1,340,128 and 360,167 measured.
  maxInitialJsTotalBytes: 1_342_000,
  maxInitialJsBrotliBytes: 360_600,
  expectedPrecachedFontCount: 5,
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
  "/assets/Debug-",
  "/assets/Collab-",
  "/assets/Search-",
  "/assets/AgentDetails-",
  "/assets/ChannelDetailsPane-",
  "/assets/MessageTracePane-",
  "/assets/KeptChatWindow-",
  "/assets/TaskPane-",
  "/assets/TaskPanel-",
  "/assets/TaskFlow-",
  "/assets/CommandPalette-",
  "/assets/NewTaskDialog-",
] as const;

describe("web bundle size and SW font precache budget", () => {
  it("keeps the channel-page entry JS, total initial JS, and SW precached fonts within CI limits", async () => {
    const distDir = inject("webBuild");
    const html = await readFile(join(distDir, "index.html"), "utf8");
    const { entryScript, preloadedScripts } = parseEntryScriptsFromHtml(html);
    const initialJsPaths = [entryScript, ...preloadedScripts];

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
    }
    expect(entryImporters, `Chunks importing ${entryBase} break cache isolation`).toEqual([]);
  });
});
