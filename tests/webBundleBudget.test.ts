/**
 * CI guard on the size of the web page's first load, vendor/lazy split boundaries,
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

import { askForReason, reasonsSince, sizeBase } from "./targetBranch.ts";
import { firstLoadAt, measureFirstLoad, webChangedSince } from "./web/firstLoad.ts";

/**
 * Ceilings of the channel page's first load and the fonts the service worker precaches, about 3% over what main measured
 * on 2026-12-23, once the portraits, the sign-in form, Activity and the Kit's lists loaded on their own (T-1744); the
 * scripts' about 3% over what it measures since the page draws what the browser kept (T-2117, 2026-12-26). What one
 * change adds is judged below, against the branch it goes onto; these catch many small additions together. Reaching one
 * is the time to look for what can load later. Raise it, by about 3% again, with the reason in the commit message.
 */
const WEB_BUNDLE_BUDGET: BundleBudgetLimits = {
  maxEntryScriptBytes: 151_000,
  maxEntryScriptBrotliBytes: 40_400,
  maxInitialJsTotalBytes: 1_400_000,
  maxInitialJsBrotliBytes: 385_000,
  maxInitialCssTotalBytes: 244_000,
  maxInitialCssBrotliBytes: 31_600,
  // Only the two Latin weights of Ioskeley Mono are precached. Pier Sans loads when the workspace opens.
  expectedPrecachedFontCount: 2,
  maxPrecachedFontBytes: 200_000,
};

/** How many compressed bytes of JS and CSS one change may add to the first load without a reason. */
const MAX_FIRST_LOAD_GROWTH = 1_000;
const FIRST_LOAD = "first-load";

const REQUIRED_PRELOADED_PREFIXES = [
  "/assets/vendor-react-",
  "/assets/vendor-ui-",
  "/assets/vendor-query-",
  "/assets/vendor-markdown-",
  "/assets/shared-ui-",
] as const;

const FORBIDDEN_INITIAL_CHUNK_PREFIXES = [
  "/assets/Activity-",
  "/assets/Login-",
  "/assets/kitSelect-",
  "/assets/vendor-select-",
  "/assets/DocEditor-",
  "/assets/DocPage-",
  "/assets/Docs-",
  "/assets/Settings-",
  "/assets/Manage-",
  "/assets/ManageUsage-",
  "/assets/Recap-",
  "/assets/Board-",
  "/assets/pageSky-",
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

const base = sizeBase();
const signed = (bytes: number): string => (bytes < 0 ? String(bytes) : `+${bytes}`);

describe("web bundle size and SW font precache budget", () => {
  it("keeps the channel-page entry JS, total initial JS, and SW precached fonts within CI limits", async () => {
    const distDir = inject("webBuild");
    expect(await readFile(join(distDir, "index.html"), "utf8")).toContain('<script src="/appearance.js"></script>');
    const { entryScript, preloadedScripts, scripts: initialJsPaths, js, css } = await measureFirstLoad(distDir);
    expect(css.bytes, "The first load's stylesheet is not found in index.html.").toBeGreaterThan(0);

    const entryScriptBytes = (await stat(join(distDir, entryScript.slice(1)))).size;
    const entryScriptBrotliBytes = (await stat(join(distDir, `${entryScript.slice(1)}.br`))).size;
    for (const scriptPath of initialJsPaths) {
      const rawSize = (await stat(join(distDir, scriptPath.slice(1)))).size;
      const brSize = (await stat(join(distDir, `${scriptPath.slice(1)}.br`))).size;
      const gzSize = (await stat(join(distDir, `${scriptPath.slice(1)}.gz`))).size;
      expect(brSize, `${scriptPath}.br should be smaller than raw`).toBeLessThan(rawSize);
      expect(gzSize, `${scriptPath}.gz should be smaller than raw`).toBeLessThan(rawSize);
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

    for (const weight of [400, 500]) {
      expect(precachedFonts.map((font) => font.path)).toContainEqual(expect.stringContaining(`/assets/ioskeley-mono-latin-${weight}-normal-`));
    }
    expect(
      evaluateBundleBudget(
        {
          entryScriptPath: entryScript,
          entryScriptBytes,
          entryScriptBrotliBytes,
          initialJsPaths,
          initialJsTotalBytes: js.bytes,
          initialJsBrotliBytes: js.brotliBytes,
          initialCssTotalBytes: css.bytes,
          initialCssBrotliBytes: css.brotliBytes,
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

    // The portraits are in a stylesheet of their own, which the worker keeps for views without a connection.
    const { stylesheets } = parseEntryScriptsFromHtml(await readFile(join(distDir, "index.html"), "utf8"));
    const withPortraits: string[] = [];
    for (const path of manifest.filter((asset) => asset.endsWith(".css"))) {
      if ((await readFile(join(distDir, path.slice(1)), "utf8")).includes("[data-portrait=")) withPortraits.push(path);
    }
    expect(withPortraits).toEqual([expect.stringMatching(/^\/assets\/portraits-/)]);
    expect(stylesheets).not.toContain(withPortraits[0]);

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

  // Builds the page a second time, so only when it is built from other files than there.
  it.runIf(base !== undefined && webChangedSince(base))("adds little to the first load, or says why (T-1603)", { timeout: 180_000, retry: 0 }, async () => {
    const [before, now] = [await firstLoadAt(base!), await measureFirstLoad(inject("webBuild"))];
    const added = { js: now.js.brotliBytes - before.js.brotliBytes, css: now.css.brotliBytes - before.css.brotliBytes };
    const growth = added.js + added.css;
    console.log(`First load, compressed: JS ${now.js.brotliBytes} (${signed(added.js)}), CSS ${now.css.brotliBytes} (${signed(added.css)}) bytes.`);
    if (reasonsSince(base!).has(FIRST_LOAD)) return;
    expect(
      growth,
      `This change adds ${growth} compressed bytes of JS and CSS to the first load; up to ${MAX_FIRST_LOAD_GROWTH} need no reason. Load it later, ${askForReason(FIRST_LOAD)}.`,
    ).toBeLessThanOrEqual(MAX_FIRST_LOAD_GROWTH);
  });

  it("loads the shared controls before the page's own code, whichever the entry names first (T-1974)", async () => {
    const distDir = inject("webBuild");
    const chunks = new Map<string, string>();
    for (const file of await readdir(join(distDir, "assets"))) {
      if (file.endsWith(".js")) chunks.set(file, await readFile(join(distDir, "assets", file), "utf8"));
    }
    const controls = [...chunks.keys()].filter((file) => file.startsWith("bits-"));
    expect(controls, "the chunk with bits.tsx of packages/design").toHaveLength(1);
    const reached = new Set<string>();
    const follow = (file: string) => {
      for (const [, next] of chunks.get(file)!.matchAll(/\b(?:from|import)\s*"\.\/([\w.-]+\.js)"/g)) {
        if (!reached.has(next!)) follow((reached.add(next!), next!));
      }
    };
    follow(controls[0]!);
    expect(reached.size).toBeGreaterThan(0);
    expect([...reached].filter((file) => /^(?:shared-ui|index|bits)-/.test(file)),
      "This chunk imports the page's and so itself: leave what bits.tsx imports out of SHARED_APP_UI_MODULES (packages/web/src/pwa/webBundle.ts)").toEqual([]);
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
